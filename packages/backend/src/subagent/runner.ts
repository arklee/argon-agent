import { existsSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import type {
	McpExposure,
	ModelRef,
	PermissionMode,
	SubagentRunItem,
	SubagentRunStatus,
	SubagentSettings,
	ThinkingLevel,
} from "@argon/shared";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime, SessionEntry } from "@earendil-works/pi-coding-agent";
import { canonicalPath } from "../sandbox-policy.ts";
import { agentFileSlug, DEFAULT_MAX_TURNS, effectiveSubagentSettings, type SubagentDefinition } from "./agents.ts";
import { forkPrompt } from "./fork.ts";
import { type SubagentPolicy, subagentPermissionMode } from "./policy.ts";
import { buildSubagentCore, describeBoundaries, REPORT_GUIDE } from "./prompt.ts";
import { type SubagentRunSummary, summarizeSubagentRun } from "./summary.ts";

const VALID_THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);

export interface SingleSubagentResult {
	index?: number;
	agent: string;
	/** Definition snapshot for resuming even after a custom preset is removed. */
	agentDefinition?: SubagentDefinition;
	agentDisplayName?: string;
	agentColor?: string;
	runName?: string;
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
	turnLimitReached?: boolean;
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
		options: {
			maxTurns: number;
			onTokens?: (tokens: number) => void;
			onActivity?: (update: { turns?: number; toolUses?: number; activity?: string }) => void;
		},
	): Promise<{
		content: string;
		stopReason?: string;
		errorMessage?: string;
		tokens: number;
		branch: SessionEntry[];
		turnLimitReached?: boolean;
	}>;
	steer(text: string): Promise<void>;
	abort(): Promise<void>;
}

export interface ForkSnapshot {
	entries: SessionEntry[];
	providerPrefix?: unknown[];
	/**
	 * The parent's provider session id. Providers key their prompt cache on it (OpenAI's `prompt_cache_key`
	 * and session-affinity headers), so the fork sends it too or its first request misses the parent's cache.
	 */
	cacheSessionId?: string;
	promptOptions: unknown;
	activeTools: string[];
	toolSchemas?: Array<{ name: string; parameters: unknown }>;
	thinkingLevel: ThinkingLevel;
	config: unknown;
	modelRef?: ModelRef;
	mcpServers?: Record<string, boolean>;
	mcpState?: Record<string, { enabled: boolean; exposure: McpExposure }>;
}
export interface SpawnChildSessionOptions {
	cwd: string;
	sessionDir: string;
	/** When set, reopen this persisted subagent transcript instead of creating a new one. */
	resumeSessionPath?: string;
	fork?: ForkSnapshot;
	parentSessionId: string;
	identity?: { id: string; handle: string };
	agent: SubagentDefinition;
	task: string;
	batchIndex?: number;
	projectTrusted: boolean;
	permissionMode: PermissionMode;
	policy: SubagentPolicy;
	systemPromptAppendices: string[];
	extraWritableRoots?: string[];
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
	getSubagentSettings: () => SubagentSettings;
	getParentPermissionMode: () => PermissionMode;
	spawnChildSession: (options: SpawnChildSessionOptions) => Promise<ChildSessionHandle>;
	releaseChildSession: (sessionId: string) => void;
	captureFork?: (input: RunSubagentInput) => ForkSnapshot;
}

export interface RunSubagentInput {
	parentSessionId: string;
	parentBranch: readonly SessionEntry[];
	toolCallId?: string;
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
	name?: string;
	signal?: AbortSignal;
	onProgress?: (result: SingleSubagentResult) => void;
	onChild?: (child: ChildSessionHandle) => void;
	identity?: { id: string; handle: string };
	onActivity?: (update: { turns?: number; toolUses?: number; activity?: string }) => void;
	fork?: ForkSnapshot;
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
	const trimmed = typeof spec === "string" ? spec.trim() : `${spec.provider}/${spec.id}`;
	if (!trimmed) return fallback;
	const slash = trimmed.indexOf("/");
	const provider = slash > 0 ? trimmed.slice(0, slash) : undefined;
	const id = slash > 0 ? trimmed.slice(slash + 1) : trimmed;
	if (provider) {
		const exact = runtime.getModel(provider, id);
		if (exact) return exact;
	}
	const available = await runtime.getAvailable();
	const normalize = (value: string) =>
		value
			.toLowerCase()
			.replace(/-\d{4}-?\d{2}-?\d{2}$/, "")
			.replaceAll(".", "-");
	for (const matches of [
		available.filter((m) => m.id === id),
		available.filter((m) => m.id.toLowerCase() === id.toLowerCase()),
		available.filter((m) => normalize(m.id) === normalize(id)),
		available.filter((m) => normalize(m.id).includes(normalize(id))),
	]) {
		const preferred = matches.filter((m) => m.provider === provider);
		if (preferred.length === 1) return preferred[0];
		if (matches.length === 1 || (provider && matches.length > 0)) return matches[0];
	}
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
		agentDisplayName: result.agentDisplayName,
		agentColor: result.agentColor,
		runName: result.runName,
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

/** Fork runtime settings are kept with the child so a later continuation uses the same loadout. */
async function readForkSnapshot(path: string): Promise<ForkSnapshot | undefined> {
	try {
		const lines = (await readFile(path, "utf8")).split(/\r?\n/);
		for (const line of lines) {
			if (!line) continue;
			const entry = JSON.parse(line) as { type?: string; customType?: string; data?: Partial<ForkSnapshot> };
			if (entry.type !== "custom" || entry.customType !== "argon.subagent_fork") continue;
			const data = entry.data;
			if (!data?.promptOptions || !Array.isArray(data.activeTools) || !data.thinkingLevel || !data.config)
				return undefined;
			return {
				entries: [],
				promptOptions: data.promptOptions,
				activeTools: data.activeTools,
				toolSchemas: data.toolSchemas,
				thinkingLevel: data.thinkingLevel,
				config: data.config,
				modelRef: data.modelRef,
				mcpServers: data.mcpServers,
				mcpState: data.mcpState,
			};
		}
	} catch {
		/* Treat older child sessions as lacking a stored snapshot. */
	}
	return undefined;
}

/** Run one isolated subagent session and return its final report plus machine-derived facts. */
export async function runSubagent(deps: RunSubagentDeps, input: RunSubagentInput): Promise<SingleSubagentResult> {
	const startedAt = Date.now();
	const settings = effectiveSubagentSettings(deps.getSubagentSettings());
	const resumeSessionPath = input.resume ? await findSubagentSessionFile(deps.agentDir, input.resume) : undefined;
	const fork = resumeSessionPath && input.fork ? await readForkSnapshot(resumeSessionPath) : input.fork;
	if (resumeSessionPath && input.fork && !fork)
		throw new Error("Cannot restore fork configuration from the child session");
	const prefModel = settings.models?.[input.agent.name];
	const prefThinking = settings.thinking?.[input.agent.name];

	// Priority: call override > settings per-agent override > frontmatter > parent model
	const modelSpec = input.modelOverride ?? prefModel ?? input.agent.model;
	const model =
		fork && !resumeSessionPath && input.parentModel
			? input.parentModel
			: fork?.modelRef
				? deps.modelRuntime.getModel(fork.modelRef.provider, fork.modelRef.id)
				: fork
					? input.parentModel
					: await resolveModelSpec(deps.modelRuntime, modelSpec, input.parentModel);
	if (fork?.modelRef && !model)
		throw new Error(`Fork model ${fork.modelRef.provider}/${fork.modelRef.id} is no longer available`);
	const thinkingLevel =
		fork?.thinkingLevel ?? resolveThinkingLevel(input.thinkingOverride, prefThinking, input.agent.thinking);

	const permissionMode = subagentPermissionMode(deps.getParentPermissionMode(), input.agent.permissionMode);
	const policy: SubagentPolicy = {
		deny: input.agent.deny ?? [],
		...(fork ? { blockSubagents: true } : {}),
		permissionMode: input.agent.permissionMode,
		...(input.agent.tools ? { allowedTools: input.agent.tools } : {}),
	};

	const enableExtensions = input.agent.extensions ?? settings.enableExtensions ?? true;
	const enableMcp = input.agent.mcp ?? settings.enableMcp ?? true;
	const enableSkills = input.agent.skills ?? settings.enableSkills ?? true;
	const maxTurns = input.maxTurnsOverride ?? input.agent.maxTurns ?? DEFAULT_MAX_TURNS;
	const promptText = fork && !resumeSessionPath ? forkPrompt(input.agent, policy, input.task) : input.task;

	const WRITABLE_TOOLS = new Set(["write", "edit", "apply_patch"]);
	const isReadOnly =
		Array.isArray(input.agent.tools) &&
		input.agent.tools.length > 0 &&
		!input.agent.tools.some((t) => WRITABLE_TOOLS.has(t.toLowerCase()));

	const systemPromptAppendices = [
		input.agent.systemPrompt,
		buildSubagentCore(isReadOnly),
		describeBoundaries(policy),
		REPORT_GUIDE,
	].filter(Boolean);

	const memory = fork ? {} : await buildMemoryAppendix(deps.agentDir, input.cwd, input.agent, input.projectTrusted);
	if (memory.appendix) systemPromptAppendices.push(memory.appendix);
	const child = await deps.spawnChildSession({
		extraWritableRoots: memory.writableRoots,
		cwd: input.cwd,
		sessionDir: subagentSessionDir(deps.agentDir, input.cwd),
		...(resumeSessionPath ? { resumeSessionPath } : {}),
		...(fork ? { fork } : {}),
		parentSessionId: input.parentSessionId,
		identity: input.identity,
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
		agentDefinition: input.agent,
		agentDisplayName: input.agent.displayName,
		agentColor: input.agent.color,
		runName: input.name,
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
			const running = child.runPrompt(promptText, {
				maxTurns,
				onActivity: input.onActivity,
				onTokens: (tokens) => {
					if (tokens !== result.tokens) {
						result.tokens = tokens;
						result.durationMs = Date.now() - startedAt;
						input.onProgress?.({ ...result });
					}
				},
			});
			input.onChild?.(child);
			const outcome = await running;
			result.content = [memory.warning, outcome.content].filter(Boolean).join("\n\n");
			result.tokens = outcome.tokens;
			result.turnLimitReached = outcome.turnLimitReached;
			result.summary = summarizeSubagentRun(outcome.branch, Date.now() - startedAt);
			if (outcome.turnLimitReached && !aborted && !input.signal?.aborted) {
				result.status = "done";
			} else if (aborted || input.signal?.aborted || outcome.stopReason === "aborted") {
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

export async function buildMemoryAppendix(
	agentDir: string,
	cwd: string,
	agent: SubagentDefinition,
	trusted: boolean,
): Promise<{ appendix?: string; writableRoots?: string[]; warning?: string }> {
	if (!agent.memory) return {};
	if (agent.memory !== "user" && !trusted)
		return { warning: `Warning: ${agent.memory} memory ignored because the project is not trusted.` };
	const root =
		agent.memory === "user"
			? join(agentDir, "agent-memory")
			: join(cwd, ".argon", agent.memory === "local" ? "agent-memory-local" : "agent-memory");
	const dir = join(root, agentFileSlug(agent.name));
	const expected =
		agent.memory === "user"
			? join(canonicalPath(agentDir), "agent-memory", agentFileSlug(agent.name))
			: join(
					canonicalPath(cwd),
					".argon",
					agent.memory === "local" ? "agent-memory-local" : "agent-memory",
					agentFileSlug(agent.name),
				);
	if (canonicalPath(dir) !== expected)
		return {
			warning:
				"Warning: memory ignored because its directory resolves through a symlink outside its designated location.",
		};

	const writable = ["write", "edit", "apply_patch"].some(
		(tool) => (!agent.tools || agent.tools.includes(tool)) && !(agent.deny ?? []).includes(tool),
	);
	if (writable) await mkdir(dir, { recursive: true });
	let contents = "";
	try {
		contents = (await readFile(join(dir, "MEMORY.md"), "utf8")).split(/\r?\n/).slice(0, 200).join("\n");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return {
		appendix: [
			`Persistent memory directory: ${dir}`,
			writable
				? "Keep MEMORY.md concise: an index linking to topic files. Update memory when useful; normal permission approvals still apply."
				: "Memory is read-only. Only the contents below are provided; do not write memory.",
			contents,
		]
			.filter(Boolean)
			.join("\n\n"),
		...(writable ? { writableRoots: [dir] } : {}),
	};
}
