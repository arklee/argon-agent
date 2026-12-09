import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { log } from "../log.ts";
import { DEFAULT_AGENT, discoverAgents, effectiveSubagentSettings, findAgent, isAgentDisabled } from "./agents.ts";
import type { RunSubagentDeps } from "./runner.ts";

export interface CreateSubagentExtensionDeps extends RunSubagentDeps {
	getParentSessionId: () => string;
	confirmProjectAgents: (names: string[], signal?: AbortSignal) => Promise<boolean>;
}

import type { SubagentManager } from "./manager.ts";

export const agentParams = Type.Object({
	prompt: Type.String({ minLength: 1 }),
	description: Type.Optional(Type.String()),
	subagent_type: Type.Optional(Type.String()),
	name: Type.Optional(Type.String()),
	model: Type.Optional(Type.String()),
	thinking: Type.Optional(Type.String()),
	max_turns: Type.Optional(Type.Number({ minimum: 1 })),
	run_in_background: Type.Optional(Type.Boolean()),
	resume: Type.Optional(Type.String()),
	inherit_context: Type.Optional(Type.Boolean()),
});
const targetParams = Type.Object({ agent_id: Type.String({ minLength: 1 }) });
const text = (value: string, details?: { subagentId: string }, isError = false) => ({
	content: [{ type: "text" as const, text: value }],
	details,
	...(isError ? { isError: true } : {}),
});
const launched = (handle: string, id: string) =>
	`Launched ${handle} (id ${id}) in the background. You will be notified when it finishes - do not poll or sleep, and never guess its result.`;
export function agentToolDescription(agentList: string): string {
	return `Launch a subagent: an isolated agent with its own context window that works on one task and reports back.

Available agent types (subagent_type, case-insensitive; default general-purpose):
${agentList}

When to use it:
- Broad searches or investigations whose intermediate output you don't need in your own context.
- Independent pieces of work that can run in parallel. Start them in one message with several Agent calls.
- Not for a single known file or a quick lookup: use your own tools for those.

Running:
- run_in_background defaults to true: the call returns at once and a <subagent_notification> arrives when it finishes. Keep working on something else meanwhile. Do not poll, sleep or call get_subagent_result in a loop, and never guess or invent a result that has not arrived.
- Set run_in_background to false only when your very next step depends on the result (critical path); the call then blocks until the subagent finishes.
- Agents that edit files at the same time must have disjoint write sets. Say in each prompt which files it owns.
- Use steer_subagent to correct a running agent or to continue a finished one in the same session (it keeps its context); use stop_subagent when its work is no longer needed.

Writing the prompt:
- The subagent sees nothing of this conversation unless inherit_context is true. Make the prompt self-contained: goal, relevant paths, constraints, what done looks like, and what to put in the report.
- Say whether it should change files or only research.
- inherit_context: true starts it from a copy of this conversation (same model; model and thinking can't be overridden then). Use it when the task depends on a lot of context already gathered here.

After it reports:
- The report is written for you, not the user, who does not see it. Relay what matters in your own words.
- Treat the report as a claim: check important changes (read the diff, run the tests) before telling the user they are done.`;
}

export function createAsyncSubagentExtension(
	deps: CreateSubagentExtensionDeps,
	getManager: () => SubagentManager,
): InlineExtension {
	return {
		name: "subagent",
		builtin: true,
		replaceable: true,
		factory(pi) {
			let registered = false;
			pi.on("session_start", async (_event, ctx) => {
				if (registered) return;
				const names = new Set(["Agent", "get_subagent_result", "steer_subagent", "stop_subagent"]);
				const conflict = pi.getAllTools().find((tool) => names.has(tool.name));
				if (conflict) {
					log.warn(`Built-in subagent tools disabled: ${conflict.name} is already registered`);
					return;
				}
				registered = true;
				const settings = effectiveSubagentSettings(deps.getSubagentSettings());
				const available = await discoverAgents(ctx.cwd, {
					agentDir: deps.agentDir,
					projectTrusted: ctx.isProjectTrusted(),
					customize: settings.customize,
				});
				const agentList = available
					.filter((agent) => agent.enabled !== false && !isAgentDisabled(agent.name, settings.disabled))
					.map((agent) => `- ${agent.name}: ${agent.description}`)
					.join("\n");
				pi.registerTool({
					name: "Agent",
					label: "Agent",
					description: agentToolDescription(agentList),
					parameters: agentParams,
					async execute(id, p, signal, update, ctx) {
						const manager = getManager();
						const awaitForeground = async (run: {
							record: { id: string; handle: string };
							settled: Promise<import("./runner.ts").SingleSubagentResult>;
							backgrounded: Promise<void>;
						}) => {
							const details = { subagentId: run.record.id };
							update?.({ content: [{ type: "text", text: "" }], details });
							const abort = () => {
								manager.stop(run.record.id);
							};
							signal?.addEventListener("abort", abort, { once: true });
							if (signal?.aborted) abort();
							try {
								const outcome = await Promise.race([run.settled, run.backgrounded.then(() => undefined)]);
								if (!outcome) return text(launched(run.record.handle, run.record.id), details);
								const facts = outcome.summary;
								return text(
									`${outcome.content ?? outcome.error ?? ""}\n\nChanged files: ${facts?.changedFiles.map((f) => `${f.path} (+${f.added}/-${f.removed})`).join(", ") || "none"}\nCommands: ${facts?.commands.length ?? 0} run, ${facts?.failedCommands ?? 0} failed\nDuration: ${outcome.durationMs} ms; tokens: ${outcome.tokens}`,
									details,
									outcome.status !== "done",
								);
							} finally {
								signal?.removeEventListener("abort", abort);
							}
						};
						if (p.resume) {
							const record = manager.resolve(p.resume);
							if (!record) throw new Error("Unknown subagent");
							if (record.status === "running" || record.status === "queued")
								throw new Error("resume requires a finished subagent");
							const background = p.run_in_background !== false;
							const run = await manager.steerDetailed(p.resume, p.prompt, background);
							if (background) return text(launched(record.handle, record.id), { subagentId: record.id });
							return awaitForeground(run);
						}
						const settings = effectiveSubagentSettings(deps.getSubagentSettings());
						const trusted = ctx.isProjectTrusted();
						const agents = await discoverAgents(ctx.cwd, {
							agentDir: deps.agentDir,
							projectTrusted: trusted,
							customize: settings.customize,
						});
						const agent = findAgent(agents, p.subagent_type ?? DEFAULT_AGENT, settings.disabled);
						if (agent.enabled === false || isAgentDisabled(agent.name, settings.disabled))
							throw new Error(`Subagent "${agent.name}" is disabled`);
						if (agent.source === "project" && !(await deps.confirmProjectAgents([agent.name], signal)))
							throw new Error("Project subagent definition was not approved");
						const run = manager.start({
							parentSessionId: deps.getParentSessionId(),
							parentBranch: ctx.sessionManager.getBranch(),
							agent,
							task: p.prompt,
							cwd: ctx.cwd,
							projectTrusted: trusted,
							parentModel: ctx.model,
							modelOverride: p.model,
							thinkingOverride: p.thinking,
							maxTurnsOverride: p.max_turns,
							inheritContextOverride: p.inherit_context,
							name: p.name,
							description: p.description?.trim() || p.prompt.trim().split(/\s+/).slice(0, 5).join(" "),
							toolCallId: id,
							background: p.run_in_background !== false,
						});
						const details = { subagentId: run.record.id };
						if (p.run_in_background !== false) return text(launched(run.record.handle, run.record.id), details);
						return awaitForeground(run);
					},
				});
				pi.registerTool({
					name: "get_subagent_result",
					label: "Get subagent result",
					description:
						"Read a subagent's status and its full report (completion notices truncate long reports). Set wait to block until the current round ends: only when you cannot continue without the result, never in a polling loop. verbose adds the subagent's tool calls and commands.",
					parameters: Type.Object({
						agent_id: Type.String(),
						wait: Type.Optional(Type.Boolean()),
						verbose: Type.Optional(Type.Boolean()),
					}),
					async execute(_id, p, signal) {
						const { record, result } = await getManager().result(p.agent_id, p.wait, signal);
						return text(
							JSON.stringify({
								id: record.id,
								handle: record.handle,
								agent: record.agent,
								status: record.status,
								round: record.round,
								mode: record.mode,
								turns: record.turns,
								tokens: record.tokens,
								toolUses: record.toolUses,
								changedFiles: record.changedFiles,
								failedCommands: record.failedCommands,
								notes: record.notes,
								report: result?.content,
								error: result?.error ?? record.error,
								...(p.verbose ? { toolCalls: result?.summary?.toolCalls, commands: result?.summary?.commands } : {}),
							}),
						);
					},
				});
				pi.registerTool({
					name: "steer_subagent",
					label: "Steer subagent",
					description:
						"Send a message to a subagent by id or name. A running one gets it before its next step; a queued one gets it when it starts; a finished, failed or stopped one continues in the same session with this message as its next instruction (it keeps its earlier context). Returns what happened: steered, queued or resumed.",
					parameters: Type.Object({ agent_id: Type.String(), message: Type.String() }),
					async execute(_id, p) {
						return text(await getManager().steer(p.agent_id, p.message));
					},
				});
				pi.registerTool({
					name: "stop_subagent",
					label: "Stop subagent",
					description:
						"Stop a running or queued subagent. Files it already changed stay changed. It can be continued later with steer_subagent.",
					parameters: targetParams,
					async execute(_id, p) {
						return text(`Stopped ${getManager().stop(p.agent_id)} subagent(s).`);
					},
				});
			});
		},
	};
}
