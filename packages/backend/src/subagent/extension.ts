import type { AgentToolResult, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { DEFAULT_AGENT, discoverAgents, effectiveSubagentSettings, findAgent, isAgentDisabled } from "./agents.ts";
import {
	findEarlierRun,
	type RunSubagentDeps,
	runSubagent,
	type SingleSubagentResult,
	type SubagentToolDetails,
} from "./runner.ts";

const MAX_TASKS = 8;
const MAX_CONCURRENCY = 4;
const MAX_CONTENT_CHARS = 50_000;

const taskSchema = Type.Object({
	agent: Type.Optional(
		Type.String({ minLength: 1, description: "Agent name (case-insensitive, default: general-purpose)" }),
	),
	task: Type.String({ minLength: 1, description: "Self-contained task brief for the subagent" }),
	model: Type.Optional(Type.String({ minLength: 1, description: "Optional model override (provider/id or id)" })),
	thinking: Type.Optional(
		Type.String({ minLength: 1, description: "Optional thinking level override (off/minimal/low/medium/high/xhigh)" }),
	),
	inherit_context: Type.Optional(
		Type.Boolean({ description: "Include parent conversation history as context (default: false)" }),
	),
	max_turns: Type.Optional(Type.Number({ minimum: 1, description: "Optional turn limit override" })),
	name: Type.Optional(Type.String({ minLength: 1, description: "Memorable run name, e.g. auth-audit" })),
	resume: Type.Optional(
		Type.String({ minLength: 1, description: "Resume an earlier run by its run name or subagent Session ID" }),
	),
});

/**
 * Flat single-object schema (no Type.Union/anyOf) for full compatibility across OpenAI-compatible,
 * DeepSeek, Anthropic, and Kimi tool-calling APIs. Single vs parallel mutual exclusion is checked at runtime.
 */
export const subagentParams = Type.Object({
	agent: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				"Agent name for single run (case-insensitive, default: general-purpose). Built-ins: general-purpose, Explore.",
		}),
	),
	task: Type.Optional(
		Type.String({ minLength: 1, description: "Self-contained task brief for a single subagent run" }),
	),
	model: Type.Optional(Type.String({ minLength: 1, description: "Optional model override (provider/id or id)" })),
	thinking: Type.Optional(
		Type.String({ minLength: 1, description: "Optional thinking level override (off/minimal/low/medium/high/xhigh)" }),
	),
	inherit_context: Type.Optional(
		Type.Boolean({ description: "Include parent conversation history as context (default: false)" }),
	),
	max_turns: Type.Optional(Type.Number({ minimum: 1, description: "Optional turn limit override" })),
	name: Type.Optional(Type.String({ minLength: 1, description: "Memorable run name, e.g. auth-audit" })),
	resume: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Resume an earlier run by its run name or subagent Session ID (single run)",
		}),
	),
	tasks: Type.Optional(
		Type.Array(taskSchema, {
			minItems: 1,
			maxItems: MAX_TASKS,
			description: `Parallel independent tasks (up to ${MAX_TASKS}, max ${MAX_CONCURRENCY} concurrent); mutually exclusive with task`,
		}),
	),
	confirmProjectAgents: Type.Optional(Type.Boolean()),
});

export interface CreateSubagentExtensionDeps extends RunSubagentDeps {
	getParentSessionId: () => string;
	confirmProjectAgents: (names: string[], signal?: AbortSignal) => Promise<boolean>;
}

function truncate(text: string): string {
	return text.length <= MAX_CONTENT_CHARS ? text : `${text.slice(0, MAX_CONTENT_CHARS)}\n[truncated]`;
}

function isFailed(result: SingleSubagentResult): boolean {
	return result.status !== "done";
}

function partialResult(
	mode: SubagentToolDetails["mode"],
	slots: SingleSubagentResult[],
): AgentToolResult<SubagentToolDetails> {
	const running = slots.filter((s) => s.status === "running").length;
	const done = slots.filter((s) => s.status === "done").length;
	return {
		content: [{ type: "text", text: `Subagents: ${done}/${slots.length} done, ${running} running...` }],
		details: { mode, results: slots.map((s) => ({ ...s })) },
	};
}

function formatFacts(result: SingleSubagentResult): string {
	const files = result.summary?.changedFiles ?? [];
	const lines = [
		`Changed ${files.length} file${files.length === 1 ? "" : "s"}:`,
		...files.slice(0, 15).map((f) => `- ${f.path} (+${f.added}/-${f.removed})`),
		...(files.length > 15 ? [`... ${files.length - 15} more files`] : []),
	];
	if (result.summary && result.summary.commands.length > 0) {
		lines.push(`Commands: ${result.summary.commands.length} run, ${result.summary.failedCommands} failed`);
	}
	lines.push(`Duration: ${result.durationMs} ms; tokens: ${result.tokens}`);
	if (result.runName) lines.push(`Run name: ${result.runName}`);
	if (result.sessionId) lines.push(`Session ID: ${result.sessionId}`);
	return lines.join("\n");
}

function formatToolContent(results: SingleSubagentResult[], mode: SubagentToolDetails["mode"]): string {
	return results
		.map((result, index) => {
			const header = mode === "parallel" ? `## ${index + 1}. ${result.agent}\n` : "";
			const diagnostic =
				result.status === "aborted"
					? "Aborted by the user (not a task failure).\n"
					: isFailed(result)
						? `Error: ${result.error ?? "subagent failed"}\n`
						: "";
			const body = truncate(result.content ?? "");
			return `${header}${diagnostic}${body}\n\n${formatFacts(result)}`.trim();
		})
		.join("\n\n");
}

/**
 * Assemble final tool result: single failure or all-parallel failure sets `isError: true`.
 * Partial failure in parallel mode leaves `isError` unset so the parent model can handle individual errors.
 */
export function finalizeSubagentResult(
	mode: SubagentToolDetails["mode"],
	results: SingleSubagentResult[],
): AgentToolResult<SubagentToolDetails> {
	const anyFailed = results.some(isFailed);
	const allFailed = results.length > 0 && results.every(isFailed);
	const isError = mode === "single" ? anyFailed : allFailed;
	return {
		content: [{ type: "text", text: formatToolContent(results, mode) }],
		details: { mode, results },
		...(isError ? { isError: true } : {}),
	} as AgentToolResult<SubagentToolDetails>;
}

async function withConcurrency<T>(
	items: T[],
	limit: number,
	worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
	let cursor = 0;
	const consume = async () => {
		while (cursor < items.length) {
			const index = cursor++;
			const item = items[index];
			if (item === undefined) return;
			await worker(item, index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, consume));
}

export function createSubagentExtension(deps: CreateSubagentExtensionDeps): InlineExtension {
	return {
		name: "subagent",
		builtin: true,
		replaceable: true,
		factory(pi) {
			pi.registerTool({
				name: "subagent",
				label: "Subagent",
				description: [
					"Delegate a self-contained task to an isolated subagent with its own context window.",
					"Built-in agents:",
					"- `Explore` (read-only): broad or multi-location codebase search (tracing flows, finding files/symbols across modules) without filling the main context. Specify thoroughness (`quick`, `medium`, or `thorough`). Not for known single-file reads/greps or code review.",
					"- `general-purpose` (full tools): parallel independent workstreams, context-heavy investigation/debugging, or well-scoped multi-file implementation and verification.",
					...(deps.getSubagentSettings().customize !== true
						? []
						: ["Custom agents in `.argon/agents/`, `.pi/agents/`, or the user agents directory are also available."]),
					"",
					"## When NOT to use",
					"- Default to doing the work yourself. Do NOT delegate single-file or small edits, quick bug fixes, or lookups when the target path or symbol is already known — use `read`, `grep`, `find`, `edit`, or `bash` directly.",
					"- Never delegate understanding: do not send vague briefs like 'investigate and fix this'. Understand the problem first, then give concrete context, paths, and acceptance criteria.",
					"- Do not duplicate searches that you already delegated to a subagent.",
					"",
					"## When to use",
					"- Parallel independent tasks: pass `{ tasks: [...] }` to run up to 8 independent tasks concurrently (max 4 concurrent).",
					"- Context protection: offload noisy multi-step exploration (`Explore`) or heavy debugging logs (`general-purpose`) so the main context stays focused.",
					"- Well-scoped larger work: delegate a self-contained multi-file task with clear boundaries and verification criteria.",
					"",
					'Use `{ task, agent?, model?, thinking?, inherit_context?, max_turns?, name?, resume? }` for one run, or `{ tasks: [...] }` for parallel runs. Set `inherit_context: true` when prior parent conversation context is needed, or pass `resume: "<run name or Session ID>"` to continue a previous subagent.',
					"",
					"Subagents complete their own task rather than delegating again, and follow normal session permissions plus any agent tool/deny rules. Returns each subagent's final report plus machine-derived facts (files changed, commands, duration, tokens).",
				].join("\n"),
				promptSnippet: "Delegate parallel, context-heavy, or broad exploration tasks to an isolated subagent",
				promptGuidelines: [
					"Handle routine reads, lookups, and small-to-medium edits directly with your own tools — do not delegate trivial changes to `general-purpose`.",
					"Proactively use `subagent` with `Explore` when a question requires broad multi-directory codebase search that would bloat the main context, and use `general-purpose` (or `tasks: [...]`) for parallel independent workstreams or well-scoped, context-heavy multi-file tasks.",
					"Never delegate understanding: give subagents self-contained briefs with concrete context and clear acceptance criteria, and avoid duplicating work you delegated.",
				],
				parameters: subagentParams,
				async execute(
					_toolCallId,
					rawParams,
					signal,
					onUpdate,
					ctx: ExtensionContext,
				): Promise<AgentToolResult<SubagentToolDetails>> {
					const params = rawParams as Static<typeof subagentParams>;
					const parallelTasks = params.tasks?.length ? params.tasks : undefined;
					if (parallelTasks && params.task) {
						throw new Error('Pass either "task" (single run) or "tasks" (parallel), not both');
					}

					const tasks: Array<Static<typeof taskSchema>> = parallelTasks
						? parallelTasks
						: (() => {
								if (!params.task) {
									throw new Error('Missing "task": pass { task } for one run or { tasks: [...] } for parallel');
								}
								return [
									{
										agent: params.agent,
										task: params.task,
										model: params.model,
										thinking: params.thinking,
										inherit_context: params.inherit_context,
										max_turns: params.max_turns,
										resume: params.resume,
										name: params.name,
									},
								];
							})();

					const mode: SubagentToolDetails["mode"] = parallelTasks ? "parallel" : "single";
					const projectTrusted = ctx.isProjectTrusted();
					const settings = effectiveSubagentSettings(deps.getSubagentSettings());
					const disabled = settings.disabled;
					const agents = await discoverAgents(ctx.cwd, {
						agentDir: deps.agentDir,
						projectTrusted,
						customize: settings.customize,
					});
					const resolved = tasks.map((t) => {
						const earlier = t.resume ? findEarlierRun(ctx.sessionManager.getBranch(), t.resume) : undefined;
						const agent =
							!t.agent && earlier?.agentDefinition
								? earlier.agentDefinition
								: findAgent(agents, t.agent ?? earlier?.agent ?? DEFAULT_AGENT, disabled);
						if (agent.enabled === false || isAgentDisabled(agent.name, disabled)) {
							throw new Error(`Subagent "${agent.name}" is disabled in settings`);
						}
						return { spec: t, agent };
					});

					if (params.confirmProjectAgents !== false) {
						const projectNames = [
							...new Set(resolved.filter((r) => r.agent.source === "project").map((r) => r.agent.name)),
						];
						if (projectNames.length > 0) {
							const approved = await deps.confirmProjectAgents(projectNames, signal);
							if (!approved) throw new Error("Project subagent definitions were not approved");
						}
					}

					const parentBranch = ctx.sessionManager.getBranch();
					const parentSessionId = deps.getParentSessionId();
					const slots: SingleSubagentResult[] = resolved.map(({ agent, spec }, index) => ({
						...(resolved.length > 1 ? { index: index + 1 } : {}),
						agent: agent.name,
						agentDisplayName: agent.displayName,
						agentColor: agent.color,
						runName: spec.name,
						task: spec.task,
						status: "queued",
						tokens: 0,
						durationMs: 0,
					}));
					const emit = () => onUpdate?.(partialResult(mode, slots));
					emit();

					await withConcurrency(resolved, MAX_CONCURRENCY, async ({ spec, agent }, index) => {
						slots[index] = { ...slots[index]!, status: "running" };
						emit();
						const startedAt = Date.now();
						let result: SingleSubagentResult;
						try {
							result = await runSubagent(deps, {
								parentSessionId,
								parentBranch,
								agent,
								task: spec.task,
								cwd: ctx.cwd,
								projectTrusted,
								batchIndex: resolved.length > 1 ? index + 1 : undefined,
								parentModel: ctx.model,
								modelOverride: spec.model,
								thinkingOverride: spec.thinking,
								inheritContextOverride: spec.inherit_context,
								maxTurnsOverride: spec.max_turns,
								resume: spec.resume,
								name: spec.name,
								signal,
								onProgress: (progress) => {
									slots[index] = progress;
									emit();
								},
							});
						} catch (error) {
							result = {
								...(resolved.length > 1 ? { index: index + 1 } : {}),
								agent: agent.name,
								agentDisplayName: agent.displayName,
								agentColor: agent.color,
								runName: spec.name,
								task: spec.task,
								status: signal?.aborted ? "aborted" : "failed",
								tokens: 0,
								durationMs: Date.now() - startedAt,
								error: error instanceof Error ? error.message : String(error),
							};
						}
						slots[index] = result;
						emit();
					});

					return finalizeSubagentResult(mode, slots);
				},
			});
		},
	};
}
