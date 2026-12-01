import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { ModelRef, PermissionMode, SubagentRunItem, SubagentRunStatus, ThinkingLevel } from "@argon/shared";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime, SessionEntry } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_TURNS, type SubagentDefinition } from "./agents.ts";
import { buildParentContext } from "./context.ts";
import { type SubagentPolicy, subagentPermissionMode } from "./policy.ts";
import { describeBoundaries, REPORT_GUIDE, SUBAGENT_CORE } from "./prompt.ts";
import { type SubagentRunSummary, summarizeSubagentRun } from "./summary.ts";

const VALID_THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);

export interface SingleSubagentResult {
	index?: number;
	agent: string;
	task: string;
	status: SubagentRunStatus;
	sessionId?: string;
	sessionPath?: string;
	model?: string;
	thinkingLevel?: string;
	tokens: number;
	durationMs: number;
	content?: string;
	error?: string;
	summary?: SubagentRunSummary;
}

export interface SubagentToolDetails {
	mode: "single" | "parallel";
	results: SingleSubagentResult[];
}

export interface ChildSessionHandle {
	readonly sessionId: string;
	readonly sessionPath: string | undefined;
	readonly modelLabel: string | undefined;
	readonly thinkingLevel: string;
	setSessionName(name: string): void;
	runPrompt(
		text: string,
		options: { maxTurns: number; onTokens?: (tokens: number) => void },
	): Promise<{
		content: string;
		stopReason?: string;
		errorMessage?: string;
		tokens: number;
		branch: SessionEntry[];
	}>;
	abort(): Promise<void>;
}

export interface SpawnChildSessionOptions {
	cwd: string;
	sessionDir: string;
	/** When set, reopen this persisted subagent transcript instead of creating a new one. */
	resumeSessionPath?: string;
	parentSessionId: string;
	agent: SubagentDefinition;
	task: string;
	batchIndex?: number;
	projectTrusted: boolean;
	permissionMode: PermissionMode;
	policy: SubagentPolicy;
	systemPromptAppendices: string[];
	model?: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	enableExtensions: boolean | string[];
	enableMcp: boolean;
	enableSkills: boolean | string[];
}

export interface RunSubagentDeps {
	agentDir: string;
	argonHome: string;
	modelRuntime: ModelRuntime;
	getSubagentSettings: () => {
		enableExtensions?: boolean;
		enableMcp?: boolean;
		enableSkills?: boolean;
		models?: Record<string, ModelRef>;
		thinking?: Record<string, ThinkingLevel>;
		disabled?: string[];
	};
	getParentPermissionMode: () => PermissionMode;
	spawnChildSession: (options: SpawnChildSessionOptions) => Promise<ChildSessionHandle>;
	releaseChildSession: (sessionId: string) => void;
}

export interface RunSubagentInput {
	parentSessionId: string;
	parentBranch: readonly SessionEntry[];
	agent: SubagentDefinition;
	task: string;
	cwd: string;
	projectTrusted: boolean;
	batchIndex?: number;
	parentModel?: Model<Api>;
	modelOverride?: string;
	thinkingOverride?: string;
	inheritContextOverride?: boolean;
	maxTurnsOverride?: number;
	/** Resume an existing subagent session by session ID or persisted session path. */
	resume?: string;
	signal?: AbortSignal;
	onProgress?: (result: SingleSubagentResult) => void;
}

/** Root directory for persisted subagent transcripts (physically isolated from main sessions). */
export function subagentSessionsRoot(agentDir: string): string {
	return join(agentDir, "sessions-subagents");
}

/** Whether `filePath` lives under the subagent transcripts root (normalized to prevent `..` bypass). */
export function isSubagentSessionPath(filePath: string, agentDir: string): boolean {
	const root = resolve(subagentSessionsRoot(agentDir));
	const normalized = resolve(filePath);
	return normalized === root || normalized.startsWith(root + sep);
}

function projectSlug(cwd: string): string {
	const slug = cwd.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	return slug || "default";
}

export function subagentSessionDir(agentDir: string, cwd: string): string {
	return join(subagentSessionsRoot(agentDir), projectSlug(cwd));
}

/**
 * Resolve a `resume` target (either an opaque subagent sessionPath or a sessionId)
 * to a verified file path inside `sessions-subagents/`.
 */
export async function findSubagentSessionFile(agentDir: string, spec: string): Promise<string> {
	const trimmed = spec.trim();
	if (!trimmed) throw new Error("Empty resume target");

	if (isAbsolute(trimmed)) {
		if (!isSubagentSessionPath(trimmed, agentDir)) {
			throw new Error("Cannot resume a session outside the subagent sessions directory");
		}
		if (!existsSync(trimmed)) {
			throw new Error(`Subagent session file not found: ${trimmed}`);
		}
		return resolve(trimmed);
	}

	const root = subagentSessionsRoot(agentDir);
	let projectDirs: string[];
	try {
		projectDirs = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
	} catch {
		throw new Error(`Unknown subagent session "${trimmed}"`);
	}

	for (const dirName of projectDirs) {
		const dirPath = join(root, dirName);
		let files: string[];
		try {
			files = (await readdir(dirPath)).filter((f) => f.endsWith(".jsonl"));
		} catch {
			continue;
		}
		for (const file of files) {
			const fullPath = join(dirPath, file);
			if (file.includes(trimmed)) return fullPath;
			try {
				const raw = await readFile(fullPath, "utf8");
				const firstLine = raw.split(/\r?\n/, 1)[0];
				if (!firstLine) continue;
				const header = JSON.parse(firstLine) as { id?: unknown };
				if (header.id === trimmed) return fullPath;
			} catch {
				// Ignore unreadable/corrupt jsonl files while scanning.
			}
		}
	}

	throw new Error(`Subagent session not found: "${trimmed}"`);
}

export function subagentSessionName(agent: string, task: string, batchIndex?: number): string {
	const identity = batchIndex === undefined ? agent : `${agent} #${batchIndex}`;
	const firstLine = (task.trim().split(/\r?\n/, 1)[0] ?? "").trim();
	const title = firstLine.length > 40 ? `${firstLine.slice(0, 40)}…` : firstLine;
	return title ? `${identity}: ${title}` : identity;
}

export async function resolveModelSpec(
	runtime: ModelRuntime,
	spec: string | ModelRef | undefined,
	fallback: Model<Api> | undefined,
): Promise<Model<Api> | undefined> {
	if (!spec) return fallback;
	if (typeof spec !== "string") {
		return runtime.getModel(spec.provider, spec.id) ?? fallback;
	}
	const trimmed = spec.trim();
	if (!trimmed) return fallback;
	const slash = trimmed.indexOf("/");
	if (slash > 0) {
		return runtime.getModel(trimmed.slice(0, slash), trimmed.slice(slash + 1)) ?? fallback;
	}
	const available = await runtime.getAvailable();
	const exact = available.filter((m) => m.id === trimmed);
	if (exact.length === 1) return exact[0];
	const lower = trimmed.toLowerCase();
	const ciExact = available.filter((m) => m.id.toLowerCase() === lower);
	if (ciExact.length === 1) return ciExact[0];
	const fuzzy = available.filter((m) => m.id.toLowerCase().includes(lower));
	if (fuzzy.length === 1) return fuzzy[0];
	return fallback;
}

export function resolveThinkingLevel(
	callOverride: string | undefined,
	prefOverride: ThinkingLevel | undefined,
	frontmatter: ThinkingLevel | undefined,
): ThinkingLevel | undefined {
	for (const candidate of [callOverride, prefOverride, frontmatter]) {
		if (candidate && VALID_THINKING.has(candidate)) return candidate as ThinkingLevel;
	}
	return undefined;
}

export function toSubagentRunItem(result: SingleSubagentResult): SubagentRunItem {
	return {
		...(result.index === undefined ? {} : { index: result.index }),
		agent: result.agent,
		task: result.task,
		status: result.status,
		...(result.sessionId ? { sessionId: result.sessionId } : {}),
		...(result.sessionPath ? { sessionPath: result.sessionPath } : {}),
		...(result.model ? { model: result.model } : {}),
		...(result.thinkingLevel ? { thinkingLevel: result.thinkingLevel } : {}),
		...(result.tokens > 0 ? { tokens: result.tokens } : {}),
		...(result.durationMs > 0 ? { durationMs: result.durationMs } : {}),
		...(result.summary ? { changedFileCount: result.summary.changedFiles.length } : {}),
		...(result.summary && result.summary.failedCommands > 0
			? { failedCommandCount: result.summary.failedCommands }
			: {}),
		...(result.error ? { error: result.error } : {}),
	};
}

/** Run one isolated subagent session and return its final report plus machine-derived facts. */
export async function runSubagent(deps: RunSubagentDeps, input: RunSubagentInput): Promise<SingleSubagentResult> {
	const startedAt = Date.now();
	const settings = deps.getSubagentSettings();
	const prefModel = settings.models?.[input.agent.name];
	const prefThinking = settings.thinking?.[input.agent.name];

	// Priority: call override > settings per-agent override > frontmatter > parent model
	const modelSpec = input.modelOverride ?? prefModel ?? input.agent.model;
	const model = await resolveModelSpec(deps.modelRuntime, modelSpec, input.parentModel);
	const thinkingLevel = resolveThinkingLevel(input.thinkingOverride, prefThinking, input.agent.thinking);

	const permissionMode = subagentPermissionMode(deps.getParentPermissionMode(), input.agent.permissionMode);
	const policy: SubagentPolicy = {
		deny: input.agent.deny ?? [],
		permissionMode: input.agent.permissionMode,
		...(input.agent.tools ? { allowedTools: input.agent.tools } : {}),
	};

	const enableExtensions = input.agent.extensions ?? settings.enableExtensions ?? true;
	const enableMcp = input.agent.mcp ?? settings.enableMcp ?? true;
	const enableSkills = input.agent.skills ?? settings.enableSkills ?? true;
	if (input.resume && input.inheritContextOverride === true) {
		throw new Error('Cannot combine "resume" with "inherit_context: true"');
	}
	const resumeSessionPath = input.resume ? await findSubagentSessionFile(deps.agentDir, input.resume) : undefined;
	const inheritContext = resumeSessionPath
		? false
		: (input.inheritContextOverride ?? input.agent.inheritContext ?? false);
	const maxTurns = input.maxTurnsOverride ?? input.agent.maxTurns ?? DEFAULT_MAX_TURNS;

	const promptText = inheritContext ? `${buildParentContext(input.parentBranch)}${input.task}` : input.task;

	const systemPromptAppendices = [
		input.agent.systemPrompt,
		SUBAGENT_CORE,
		describeBoundaries(policy),
		REPORT_GUIDE,
	].filter(Boolean);

	const child = await deps.spawnChildSession({
		cwd: input.cwd,
		sessionDir: subagentSessionDir(deps.agentDir, input.cwd),
		...(resumeSessionPath ? { resumeSessionPath } : {}),
		parentSessionId: input.parentSessionId,
		agent: input.agent,
		task: input.task,
		batchIndex: input.batchIndex,
		projectTrusted: input.projectTrusted,
		permissionMode,
		policy,
		systemPromptAppendices,
		model,
		thinkingLevel,
		enableExtensions,
		enableMcp,
		enableSkills,
	});

	const result: SingleSubagentResult = {
		...(input.batchIndex === undefined ? {} : { index: input.batchIndex }),
		agent: input.agent.name,
		task: input.task,
		status: "running",
		sessionId: child.sessionId,
		sessionPath: child.sessionPath,
		model: child.modelLabel,
		thinkingLevel: child.thinkingLevel,
		tokens: 0,
		durationMs: 0,
	};

	let aborted = false;
	const onAbort = () => {
		aborted = true;
		void child.abort();
	};
	if (input.signal) {
		if (input.signal.aborted) onAbort();
		else input.signal.addEventListener("abort", onAbort, { once: true });
	}

	try {
		if (!resumeSessionPath) {
			child.setSessionName(subagentSessionName(input.agent.name, input.task, input.batchIndex));
		}
		// Notify parent UI immediately so the user can inspect the live child session before first token.
		input.onProgress?.({ ...result });

		if (!aborted) {
			const outcome = await child.runPrompt(promptText, {
				maxTurns,
				onTokens: (tokens) => {
					if (tokens !== result.tokens) {
						result.tokens = tokens;
						result.durationMs = Date.now() - startedAt;
						input.onProgress?.({ ...result });
					}
				},
			});
			result.content = outcome.content;
			result.tokens = outcome.tokens;
			result.summary = summarizeSubagentRun(outcome.branch, Date.now() - startedAt);
			if (aborted || input.signal?.aborted || outcome.stopReason === "aborted") {
				result.status = "aborted";
			} else if (outcome.stopReason === "error") {
				result.status = "failed";
				result.error = outcome.errorMessage ?? "Subagent model error";
			} else {
				result.status = "done";
			}
		} else {
			result.status = "aborted";
		}
	} catch (error) {
		result.status = aborted || input.signal?.aborted ? "aborted" : "failed";
		result.error = error instanceof Error ? error.message : String(error);
	} finally {
		input.signal?.removeEventListener("abort", onAbort);
		result.durationMs = Date.now() - startedAt;
		deps.releaseChildSession(child.sessionId);
	}

	// Clear sessionPath if no transcript file was ever persisted (e.g. failed before first message).
	if (result.sessionPath && !existsSync(result.sessionPath)) {
		result.sessionPath = undefined;
	}

	return result;
}
