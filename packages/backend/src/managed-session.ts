/**
 * One loaded pi session. Owns the AgentSessionRuntime, translates pi events to Argon events,
 * keeps the authoritative SessionState (via the shared reducer), numbers events, and keeps a
 * replay buffer so reconnecting clients can catch up without a full snapshot.
 *
 * The agent's lifecycle is independent of clients: runs continue and interactions stay pending
 * while no client is attached.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
	AgentModeInfo,
	AvailableToolInfo,
	ContextBreakdownSnapshot,
	ExtensionToolView,
	FileDiff,
	LiveHttpExchange,
	Methods,
	TranscriptItem,
} from "@argon/shared";
import {
	applySessionEvent,
	type BranchPoint,
	type CompletionItem,
	type ContextUsageInfo,
	createEmptySessionState,
	type ImageData,
	type Interaction,
	type InteractionResponse,
	type McpAction,
	type McpExposure,
	type ModelRef,
	normalizePermissionMode,
	type PermissionMode,
	type SessionDiagnostic,
	type SessionEvent,
	type SessionEventEnvelope,
	type SessionRunOutcome,
	type SessionSnapshot,
	type SessionState,
	type SessionTreeSnapshot,
	type SessionTreeSummary,
	type SlashCommand,
	type ThinkingLevel,
	type TuiAction,
	type TuiActionResult,
} from "@argon/shared";
import {
	type AgentSession,
	type AgentSessionEvent,
	type AgentSessionRuntime,
	type AgentToolResult,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	type DefaultProjectTrust,
	type LoadExtensionsResult,
	type ModelRuntime,
	type ResourceDiagnostic,
	type SessionEntry,
	SessionManager,
	SettingsManager,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { patchFileDiffs, planPatch } from "./apply-patch.ts";
import { createAskExtension } from "./ask.ts";
import { AutoTitleController, type TitleModel } from "./auto-title.ts";
import {
	createBuiltinExtensions,
	createPreApprovalExtensions,
	defaultEnabled,
	sessionMcpOptions,
} from "./builtin-extensions.ts";
import { buildContextBreakdown } from "./context-breakdown.ts";
import { previewDiff, resultDiff } from "./diff-preview.ts";
import { type ExtensionConfigStore, extensionId } from "./extension-config.ts";
import { displayHints, ExtensionRenderer } from "./extension-render.ts";
import {
	createExtensionUiBridge,
	type ExtensionNotificationRequest,
	type ExtensionUiBridge,
} from "./extension-ui-bridge.ts";
import { completeFile, type FileCompletion } from "./file-completion.ts";
import { createFileLinkPromptExtension } from "./file-link-prompt.ts";
import { attributedBroker, InteractionBroker } from "./interactions.ts";
import { LiveHttpBuffer } from "./live-http-buffer.ts";
import { createLogger } from "./log.ts";
import { isVmEntryTool } from "./vm-codemode/active.ts";
import { createVmCallGuardExtension } from "./vm-codemode/call-guard.ts";

const log = createLogger("session");

import { RESPONSES_COMPACTION_APIS } from "../vendor/codex-compact/src/model-api.ts";
import { CODEMODE_WRAPPER_TOOLS } from "./codemode-registry.ts";
import { imagegenAvailable } from "./codex-imagegen.ts";
import { CODEX_TOOLS_SUPPORTED, supportsCodexTools } from "./codex-support.ts";
import { createCodexToolsExtension } from "./codex-tools.ts";
import { ExecSessionManager } from "./exec-session-manager.ts";
import { createGoalExtension } from "./goal.ts";
import { createMcpBridge, type McpBridge, type McpSignInUi } from "./mcp-bridge.ts";
import { activeToolNames, presetBaseline } from "./model-family.ts";
import { EDIT_TOOLS, MODEL_FEATURES, reconcileFeatures, toolFeature } from "./model-features.ts";
import { createNestedDiffExtension } from "./nested-diffs.ts";
import { encodeNestedReads, NESTED_READS_ENTRY } from "./nested-reads.ts";
import { configureSessionPackageManager, type PackageBunHost } from "./package-manager-command.ts";
import { createPermissionExtension, type ToolCallCheck, type ToolCallDecision } from "./permissions.ts";
import { createPlanModeExtension, PLAN_MODE_AVAILABLE_ENTRY, PLAN_MODE_ENTRY, planInstructions } from "./plan-mode.ts";
import { createPresetExtension, ModeRegistry } from "./preset-extension.ts";
import { defaultAgentConfig } from "./presets.ts";
import type { ResolvedProjectTrust } from "./project-trust.ts";
import { RequestError } from "./request-error.ts";
import { createSandboxExtension, type ShellHost, sandboxFor } from "./sandbox.ts";
import { effectiveMode } from "./sandbox-policy.ts";
import { SessionSkills } from "./session-skills.ts";
import { projectSessionTree } from "./session-tree.ts";
import { type ArgonSettingsStore, globalModelDefaults } from "./settings.ts";
import { type ModelShell, resolveModelShell } from "./shell-spawn.ts";
import { discoverAgents, effectiveSubagentSettings, findAgent, isAgentDisabled } from "./subagent/agents.ts";
import { completedForkBranch, forkPrompt } from "./subagent/fork.ts";
import type { ChildSessionHandle, SpawnChildSessionOptions } from "./subagent/index.ts";
import { foldSubagentEntries, SubagentManager } from "./subagent/manager.ts";
import { subagentPermissionMode } from "./subagent/policy.ts";
import { isSubagentSessionPath } from "./subagent/runner.ts";
import type { CreateSubagentExtensionDeps } from "./subagent/tools.ts";
import { createAsyncSubagentExtension } from "./subagent/tools.ts";
import { agentDisplayFromResult, describeToolCall, subagentDisplayFromResult } from "./tool-display.ts";
import { type EscalationMode, evaluateToolCall, mergeEscalationMode } from "./tool-policy.ts";
import { type AgentConfigStore, type ResolvedAgentConfig, resolveAgentConfig } from "./tool-presets.ts";
import {
	contentToText,
	isPackageSource,
	MESSAGE_TIMING_ENTRY,
	type MessageTiming,
	messageToItem,
	projectHistory,
	TOOL_SOURCES_ENTRY,
	type ToolSources,
	toolResultOutput,
	toolSourceHint,
	vmWaitingNamespaces,
} from "./translate.ts";
import { theme as displayTheme } from "./tui-host.ts";
import { createTurnDiffExtension, installTurnDiffHook, TURN_DIFF_ENTRY, TurnDiffTracker } from "./turn-diff.ts";
import { createUIBridge } from "./ui-bridge.ts";
import type { VmCodemodeControls, VmCodemodeHooks } from "./vm-codemode/index.ts";
import { webSearchAvailability } from "./web-search/index.ts";
import { createWriteDiffExtension } from "./write-diff.ts";

type RenderComponent = import("@earendil-works/pi-tui").Component;
interface ToolViewRow {
	name: string;
	args: unknown;
	executionStarted: boolean;
	renderers: ToolRenderers;
	state: Record<string, unknown>;
	components: Partial<Record<"call" | "result", RenderComponent>>;
	timers: Partial<Record<"call" | "result", NodeJS.Timeout>>;
	lastRender: Partial<Record<"call" | "result", number>>;
	historyResult?: unknown;
	view: ExtensionToolView;
	result?: AgentToolResult<unknown>;
	partial: boolean;
	isError: boolean;
	durationMs?: number;
}

const REPLAY_BUFFER_SIZE = 5000;
const PERMISSION_ENTRY = "argon.permission_mode";
/** "Allow for this session" choices, so they survive unloading the session. */
const SESSION_ALLOW_ENTRY = "argon.session_allow";
/** Tool calls the user denied: pi stores them as plain error results. */
const TOOL_BLOCKED_ENTRY = "argon.tool_blocked";
const MAX_UNDELIVERED_NOTIFICATIONS = 20;
const UNDELIVERED_NOTIFICATION_TTL_MS = 60_000;
const IDEMPOTENCY_CACHE_SIZE = 200;
const MAX_PENDING_WRITE_DIFFS = 100;
const MAX_DIAGNOSTICS = 100;

function extractImages(content: unknown): ImageData[] {
	if (!Array.isArray(content)) return [];
	return content.flatMap((part: { type?: string; data?: unknown; mimeType?: unknown }) =>
		part?.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string"
			? [{ mimeType: part.mimeType, data: part.data }]
			: [],
	);
}

export interface ManagedSessionDeps {
	onNotification?: (notice: ExtensionNotificationRequest, session: ManagedSession) => void;
	packageBunHost?: PackageBunHost;
	agentDir: string;
	modelRuntime: ModelRuntime;
	nativeAccountBase?(id: string): string | undefined;
	/** Default permission mode and persisted "always allow" rules. */
	settings: ArgonSettingsStore;
	/** Global agent configuration store (decisions D44). */
	agentConfigStore?: AgentConfigStore;
	extensionConfig?: ExtensionConfigStore;
	/** `extensions`: the user-level extensions pi loads before trust is known (for the `project_trust` event). */
	resolveProjectTrust(
		cwd: string,
		defaultTrust: DefaultProjectTrust,
		extensions: LoadExtensionsResult | undefined,
		onError: (message: string) => void,
	): Promise<ResolvedProjectTrust>;
	/**
	 * Session switches started by extensions (pi's newSession / fork / switchSession). The registry
	 * loads the target and tells clients to follow; Argon keeps one ManagedSession per session.
	 */
	sessionHost?: ExtensionSessionHost;
	/** Whether `cwd` is a folderless session's own directory (decisions D53). */
	isFolderless?(cwd: string): boolean;
}

/** Older native aliases recorded the base provider on replies, which pi prefers over model_change. */
export function legacyAccountModel(
	branch: readonly SessionEntry[],
	{ nativeAccountBase, modelRuntime }: Pick<ManagedSessionDeps, "nativeAccountBase" | "modelRuntime">,
) {
	const index = branch.findLastIndex((entry) => entry.type === "model_change");
	const change = branch[index];
	if (change?.type !== "model_change") return undefined;
	const base = nativeAccountBase?.(change.provider);
	if (!base) return undefined;
	let lastProvider: string | undefined;
	for (let i = index + 1; i < branch.length; i++) {
		const entry = branch[i]!;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const { provider, model, api } = entry.message;
		if (model !== change.modelId || (provider !== base && provider !== change.provider) || api === "pi-virtual")
			return undefined;
		lastProvider = provider;
	}
	if (lastProvider !== base || !modelRuntime.hasConfiguredAuth(change.provider)) return undefined;
	return modelRuntime.getPhysicalModel(change.provider, change.modelId);
}

export interface ExtensionSessionHost {
	createSession(
		cwd: string,
		options: { parentSession?: string; setup?: (sessionManager: SessionManager) => Promise<void> },
	): Promise<ManagedSession>;
	openSession(sessionPath: string): Promise<ManagedSession>;
	/** Clients showing `from` should switch to `to`. */
	announce(from: ManagedSession, to: ManagedSession): void;
	/** An extension called ctx.shutdown() (deferred until the session is idle). */
	shutdown?(session: ManagedSession): boolean;
	/** Spawn and register an isolated read-only subagent child session. */
	spawnSubagent?(options: SubagentRuntimeOptions): Promise<ChildSessionHandle>;
	/** Release a finished subagent child session (unloaded once no client is viewing it). */
	releaseSubagent?(sessionId: string): void;
}

export type SubagentRuntimeOptions = SpawnChildSessionOptions & {
	onParentPolicyChange?: (stop: () => void) => () => void;
	parentBroker: InteractionBroker;
	parentAllowedDomains: Set<string>;
	getParentPermissionMode?: () => PermissionMode;
	getParentPromptPermissionMode?: () => PermissionMode;
	getParentPlanMode?: () => { active: boolean; planPath: string } | undefined;
	parentPlanAvailable?: boolean;
};

/** What a new session should be created from (see ManagedSession.load). */
export type SessionTarget =
	| {
			kind: "new";
			cwd: string;
			parentSession?: string;
			setup?: (sessionManager: SessionManager) => Promise<void>;
	  }
	| { kind: "open"; sessionPath: string; readOnly?: boolean }
	| { kind: "subagent"; config: SubagentRuntimeOptions };

export type PromptDisposition = "started" | "queued" | "handled";

export class ManagedSession {
	private state: SessionState;
	private seq = 0;
	private readonly buffer: SessionEventEnvelope[] = [];
	private replayOmittedThrough = 0;
	private readonly listeners = new Set<(envelope: SessionEventEnvelope) => void>();
	private readonly clientDetachListeners = new Set<() => void>();
	private readonly idleStateListeners = new Set<() => void>();
	private clientCount = 0;
	private undeliveredNotifications: {
		event: Extract<SessionEvent, { type: "notification" }>;
		at: number;
		seq: number;
	}[] = [];
	private shutdownRequested = false;
	private displayRenderer = new ExtensionRenderer();
	private toolViews = new Map<string, ToolViewRow>();
	private readonly pendingToolSources = new Map<string, { source: string; confirmed: boolean }>();
	private noticeViews = new Map<string, string[] | undefined>();
	private disposeWidgets: () => void = () => {};
	private updateEditorText: (text: string) => void = () => {};
	/** When the session was created (its file header), for listing sessions that have no file yet. */
	readonly createdAt: number;
	private readonly broker: InteractionBroker;
	private readonly childInteractions = new Map<string, string>();
	private readonly promptResults = new Map<string, Promise<PromptDisposition>>();
	private sessionEscalationMode: EscalationMode | undefined;
	private readonly networkAllowedDomains = new Set<string>();
	private readonly sessionWritableRoots = new Set<string>();
	private readonly sessionAllowedTools = new Set<string>();
	private toolSetPending = false;
	private skills?: SessionSkills;
	private skillPromptPending = false;
	/** A newer global config waiting for the turn to finish; `appliedConfig` stays what this turn runs with. */
	private pendingConfig: ResolvedAgentConfig | undefined;
	private featureState: Record<string, boolean> = {};
	private readonly editFallbackWarnings = new Set<string>();
	private resolvedEditTools: string[] = [];
	private presetsEnabled?: boolean;
	private shellHost?: ShellHost;
	private readonly presetAddedTools = new Set<string>();
	private readonly presetRemovedTools = new Set<string>();
	private readonly modeRegistry: ModeRegistry;
	private readonly agentConfigStore?: AgentConfigStore;
	private readonly writeDiffs = new Map<string, FileDiff[]>();
	private readonly nestedImages = new Map<string, ImageData[]>();
	private unsubscribe: (() => void) | undefined;
	private liveItemCounter = 0;
	private currentAssistantItemId: string | undefined;
	private firstAssistantDeltaAt: number | undefined;
	private currentRunAssistantError = false;
	private disposed = false;
	private appliedProjectTrust: boolean | undefined;
	private configReloadPending = false;
	private trustRefreshPending = false;
	private trustRefresh: Promise<void> | undefined;
	private promptPreflights = 0;
	// pi dispatches slash commands with just their text. Keep attachments scoped to the
	// originating prompt, including across asynchronous confirmation dialogs.
	private readonly commandImages = new AsyncLocalStorage<ImageData[]>();
	private goalStartup?: AbortController;
	private reloading = false;
	private resourceDiagnostics = new Map<string, SessionDiagnostic>();
	private settingsDiagnostics: ResourceDiagnostic[] = [];
	private diagnosticCounter = 0;
	private hasReloaded = false;
	private readonly trust: { extensions?: LoadExtensionsResult; decision?: ResolvedProjectTrust };
	private readonly subagentConfig?: SubagentRuntimeOptions;
	private readonly readOnly: boolean;
	private planSender?: (text: string) => void;
	private subagentDeps?: CreateSubagentExtensionDeps;
	subagentManager?: SubagentManager;
	private wakingParent = 0;
	private stoppingRun = false;
	private readonly subagentSteerIds = new Map<string, Promise<import("@argon/shared").SubagentSteerDisposition>>();
	steerManagedSubagent(target: string, text: string, id: string) {
		const existing = this.subagentSteerIds.get(id);
		if (existing) return existing;
		const result = this.requireSubagentManager().steer(target, text);
		this.subagentSteerIds.set(id, result);
		void result.catch(() => this.subagentSteerIds.delete(id));
		if (this.subagentSteerIds.size > 256) this.subagentSteerIds.delete(this.subagentSteerIds.keys().next().value!);
		return result;
	}
	requireSubagentManager(): SubagentManager {
		if (!this.subagentManager) throw new Error("Subagents unavailable");
		return this.subagentManager;
	}
	private readonly mentionResults = new Map<
		string,
		Promise<{ disposition: "started" | import("@argon/shared").SubagentSteerDisposition; subagentId: string }>
	>();
	private readonly extensionIds: Map<string, string>;
	private readonly liveHttp = new LiveHttpBuffer();
	private lastRequestContext?: unknown[];
	private activeRunFirstUserTimestamp?: number;
	private turnDiffTracker?: TurnDiffTracker;
	private abortVmActive?: (reason?: string) => void;
	private execDeliveryPaused = false;
	private execTimer?: NodeJS.Timeout;
	private readonly execSessions = new ExecSessionManager(
		() => {
			this.scheduleExecNotice();
			this.notifyIdleStateChanged();
		},
		(toolCallId, process, command) => {
			if (this.disposed) return;
			this.emit({ type: "exec_process", toolCallId, process, command });
			if (process.status !== "running" && this.state.tools[toolCallId]) {
				try {
					this.session.sessionManager.appendCustomEntry("argon.exec_process", { toolCallId, process });
				} catch (error) {
					log.error("Could not record process exit", error);
				}
			}
		},
	);

	stopProcess(id: number) {
		this.execSessions.stop(id);
	}

	private get hasPendingExecNotice() {
		return !this.execDeliveryPaused && this.execSessions.hasCompletions;
	}

	// A live run claims results at turn_end. Batch idle exits and recheck after preflight/reload.
	private scheduleExecNotice() {
		if (this.isStoppingWork || this.isRunning || this.execTimer || !this.hasPendingExecNotice) return;
		this.execTimer = setTimeout(() => {
			this.execTimer = undefined;
			if (this.isStoppingWork || this.isRunning || !this.hasPendingExecNotice) return;
			if (!this.isIdleForChanges() || !this.session.isIdle || this.trustRefresh || this.goalStartup)
				return this.scheduleExecNotice();
			this.deliverExecNotice();
		}, 200).unref();
	}

	private deliverExecNotice() {
		if (this.isStoppingWork || !this.hasPendingExecNotice) return;
		const batch = this.execSessions.takeCompletions();
		const wake = !this.isRunning;
		if (wake) this.wakingParent++;
		void this.session
			.sendCustomMessage(
				{
					customType: "argon.exec_completion",
					display: false,
					content: `Background shell completion (untrusted command output):\n${JSON.stringify(batch)}`,
				},
				{ triggerTurn: true, deliverAs: "steer" },
			)
			.catch((error) => {
				log.error("Could not deliver process exit", error);
				if (!this.isStoppingWork)
					this.emit({ type: "notification", level: "error", message: `Could not deliver process exit: ${error}` });
			})
			.finally(() => {
				if (wake) this.wakingParent--;
				this.notifyIdleStateChanged();
			});
	}

	private readonly childPolicyListeners = new Set<() => void>();
	private detachParentPolicy?: () => void;

	private revokeExecSessions(): void {
		this.execSessions.stopAll();
		for (const stop of this.childPolicyListeners) stop();
	}

	private constructor(
		private readonly runtime: AgentSessionRuntime,
		private readonly mcp: McpBridge,
		private readonly extensionUi: ExtensionUiBridge,
		private readonly agentDir: string,
		permissionMode: PermissionMode,
		private appliedConfig: ResolvedAgentConfig,
		private readonly resolveProjectTrust: ManagedSessionDeps["resolveProjectTrust"],
		projectTrust: ResolvedProjectTrust | undefined,
		private readonly sessionHost?: ExtensionSessionHost,
		private readonly modelRuntime?: ModelRuntime,
		private readonly settings?: ArgonSettingsStore,
		trust: { extensions?: LoadExtensionsResult; decision?: ResolvedProjectTrust } = {},
		options: {
			readOnly?: boolean;
			folderless?: boolean;
			subagent?: SubagentRuntimeOptions;
			extensionIds?: Map<string, string>;
			modeRegistry?: ModeRegistry;
			agentConfigStore?: AgentConfigStore;
		} = {},
	) {
		const session = runtime.session;
		this.trust = trust;
		this.extensionIds = options.extensionIds ?? new Map();
		this.modeRegistry = options.modeRegistry ?? new ModeRegistry();
		this.agentConfigStore = options.agentConfigStore;
		this.subagentConfig = options.subagent;
		this.readOnly = Boolean(options.readOnly || options.subagent);
		const created = Date.parse(session.sessionManager.getHeader()?.timestamp ?? "");
		this.createdAt = Number.isNaN(created) ? Date.now() : created;
		this.autoTitle = this.modelRuntime
			? new AutoTitleController({
					runtime: this.modelRuntime,
					sessionId: session.sessionId,
					onTitle: (title, entryId, generation) => {
						if (this.disposed || this.state.name) return false;
						if (this.autoTitle?.getGeneration() !== generation) return false;
						if (this.firstValidUserEntry()?.entryId !== entryId) return false;
						this.session.setSessionName(title);
						return true;
					},
				})
			: undefined;
		const allEntries = session.sessionManager.getEntries();
		const forkMarkerIndex = options.subagent
			? allEntries.findLastIndex((entry) => entry.type === "custom" && entry.customType === "argon.subagent_fork")
			: -1;
		const allowEntries = forkMarkerIndex >= 0 ? allEntries.slice(forkMarkerIndex + 1) : allEntries;
		for (const entry of allowEntries) {
			if (entry.type !== "custom" || entry.customType !== SESSION_ALLOW_ENTRY) continue;
			const data = entry.data as
				| { tool?: unknown; unsandboxed?: unknown; writableDir?: unknown; escalationMode?: unknown }
				| undefined;
			if (typeof data?.writableDir === "string") {
				this.sessionWritableRoots.add(data.writableDir);
			} else if (data?.escalationMode === "workspace-write" || data?.escalationMode === "full-access") {
				this.sessionEscalationMode = mergeEscalationMode(this.sessionEscalationMode, data.escalationMode);
			} else if ((data?.tool === "bash" || data?.tool === "powershell") && data.unsandboxed === true) {
				this.sessionEscalationMode = mergeEscalationMode(this.sessionEscalationMode, "full-access");
			} else if (typeof data?.tool === "string") {
				this.sessionAllowedTools.add(data.tool);
			}
		}
		this.state = createEmptySessionState({
			sessionId: session.sessionId,
			cwd: runtime.cwd,
			sessionPath: session.sessionFile,
		});
		if (this.readOnly) this.state.readOnly = true;
		if (options.folderless) this.state.folderless = true;
		if (options.subagent) {
			this.state.parentSessionId = options.subagent.parentSessionId;
			this.state.subagent = {
				agent: options.subagent.agent.name,
				...options.subagent.identity,
				task: options.subagent.task,
				...(options.subagent.batchIndex === undefined ? {} : { batchIndex: options.subagent.batchIndex }),
			};
		}
		this.state.permissionMode = effectiveMode(permissionMode, settings?.support);
		this.state.projectTrust = projectTrust?.info;
		this.appliedProjectTrust = projectTrust?.trusted;
		this.state.mcp = mcp.status;
		this.broker = new InteractionBroker({
			onUpdated: (interaction) => this.emit({ type: "interaction_updated", interaction }),
			onRequested: (interaction) => {
				if (interaction.subagent) {
					this.childInteractions.set(interaction.id, interaction.subagent.id);
					this.subagentManager?.setWaiting(interaction.subagent.id, true);
				}
				this.emit({ type: "interaction_requested", interaction });
			},
			onResolved: (interactionId) => {
				const subagentId = this.childInteractions.get(interactionId);
				this.childInteractions.delete(interactionId);
				if (subagentId && ![...this.childInteractions.values()].includes(subagentId))
					this.subagentManager?.setWaiting(subagentId, false);
				this.emit({ type: "interaction_resolved", interactionId });
			},
		});
	}

	/** Create a new session in `cwd`, or open an existing session file. */
	static async load(target: SessionTarget, deps: ManagedSessionDeps): Promise<ManagedSession> {
		const extensionIds = new Map<string, string>();
		const modeRegistry = new ModeRegistry();
		// The permission extension is created before the ManagedSession exists; it calls through this ref.
		let self: ManagedSession | undefined;
		let shellHost: ShellHost | undefined;
		const turnDiffTracker = new TurnDiffTracker(
			(diff) => self?.emit({ type: "turn_diff", diff }),
			(diff) => self?.session.sessionManager.appendCustomEntry(TURN_DIFF_ENTRY, diff),
		);
		const permissionExtension = createPermissionExtension({
			checkToolCall: (check) =>
				self ? self.checkToolCall(check) : Promise.resolve({ allow: false, reason: "Session not ready" }),
		});
		const writeDiffExtension = createWriteDiffExtension({
			takeWriteDiff: (toolCallId) => self?.takeWriteDiff(toolCallId),
		});
		const nestedDiffExtension = createNestedDiffExtension({
			getNestedDiffs: (id) =>
				Object.fromEntries(
					Object.values(self?.state.tools ?? {})
						.filter((tool) => tool.parentToolCallId === id && tool.diffs !== undefined)
						.map((tool) => [tool.toolCallId, tool.diffs!]),
				),
		});
		const mcp = createMcpBridge();
		let skills: SessionSkills | undefined;
		const extensionUi = createExtensionUiBridge({
			onNotification: (notice) => {
				if (self && !self.disposed && !self.isReadOnly) deps.onNotification?.(notice, self);
			},
		});
		let projectTrust: ResolvedProjectTrust | undefined;
		const trust: { extensions?: LoadExtensionsResult; decision?: ResolvedProjectTrust } = {};
		const trustErrors: string[] = [];
		const onTrustError = (message: string) => {
			log.warn(message);
			if (self) self.appendDiagnostic({ level: "error", source: "extension", message });
			else trustErrors.push(message);
		};

		let vmControls: VmCodemodeControls | undefined;
		let vmUnsubscribe: (() => void) | undefined;
		const bindVmControls = () => {
			vmUnsubscribe?.();
			vmUnsubscribe = undefined;
			if (!vmControls) return;
			const waitingBroker = target.kind === "subagent" ? target.config.parentBroker : self?.broker;
			if (!waitingBroker) return;
			const filter =
				target.kind === "subagent"
					? target.config.identity
						? (interaction: Interaction) => interaction.subagent?.id === target.config.identity!.id
						: () => true
					: (interaction: Interaction) => !interaction.subagent;
			vmControls.setTimersPaused(waitingBroker.isWaiting(filter));
			vmUnsubscribe = waitingBroker.subscribeWaiting(filter, (waiting) => vmControls?.setTimersPaused(waiting));
			if (self) self.abortVmActive = (reason) => vmControls?.abortActive(reason);
		};
		const vmCodemodeHooks: VmCodemodeHooks = {
			onEngineReady(controls) {
				vmControls = controls;
				bindVmControls();
				return () => {
					vmUnsubscribe?.();
					vmUnsubscribe = undefined;
					if (vmControls === controls) vmControls = undefined;
					if (self) self.abortVmActive = undefined;
				};
			},
		};

		let subagentDeps: CreateSubagentExtensionDeps | undefined;
		const subagentConfig =
			target.kind === "subagent"
				? {
						...target.config,
						parentBroker: target.config.identity
							? attributedBroker(target.config.parentBroker, target.config.identity)
							: target.config.parentBroker,
					}
				: undefined;
		const isReadOnlyTarget = Boolean(subagentConfig || (target.kind === "open" && target.readOnly));
		const fork = subagentConfig?.fork;
		let restoreForkPrefix = Boolean(fork && subagentConfig && !subagentConfig.resumeSessionPath);
		const forkUserPrompt =
			fork && subagentConfig && !subagentConfig.resumeSessionPath
				? forkPrompt(subagentConfig.agent, subagentConfig.policy, subagentConfig.task)
				: undefined;
		let pendingForkPrompt = forkUserPrompt;

		const createRuntime: CreateAgentSessionRuntimeFactory = async ({
			cwd,
			agentDir,
			sessionManager,
			sessionStartEvent,
		}) => {
			const settingsManager = SettingsManager.create(cwd, agentDir, {
				projectTrusted: subagentConfig ? subagentConfig.projectTrusted : false,
			});
			globalModelDefaults(settingsManager);
			await configureSessionPackageManager(
				settingsManager,
				agentDir,
				deps.packageBunHost ?? { bunForPackages: async () => undefined },
			);
			const resolveReloadTrust = async ({ extensionsResult }: { extensionsResult: LoadExtensionsResult }) => {
				trust.extensions = extensionsResult;
				if (subagentConfig) {
					projectTrust = {
						trusted: subagentConfig.projectTrusted,
						info: { status: subagentConfig.projectTrusted ? "trusted" : "untrusted" },
					};
					trust.decision = projectTrust;
					return subagentConfig.projectTrusted;
				}
				projectTrust = await deps.resolveProjectTrust(
					cwd,
					settingsManager.getDefaultProjectTrust(),
					extensionsResult,
					onTrustError,
				);
				trust.decision = projectTrust;
				return projectTrust.trusted;
			};

			const subagentExtensionFilter =
				subagentConfig && !fork
					? (resource: { path: string; enabled: boolean }) => {
							const lower = resource.path.toLowerCase();
							if (lower === "builtin:ask" || lower === "builtin:todo") {
								return false;
							}
							if (subagentConfig.enableExtensions === false) return false;
							if (Array.isArray(subagentConfig.enableExtensions)) {
								const allow = subagentConfig.enableExtensions.map((s) => s.toLowerCase());
								const matched = allow.some(
									(name) =>
										lower === `builtin:${name}` ||
										lower.endsWith(`/${name}.ts`) ||
										lower.endsWith(`/${name}.js`) ||
										lower.includes(`/${name}/`),
								);
								if (!matched) return false;
							}
							return deps.extensionConfig
								? deps.extensionConfig.filter(resource as never)
								: defaultEnabled(extensionId(resource as never), resource.enabled);
						}
					: deps.extensionConfig?.filter;

			const builtinFactories =
				subagentConfig && !fork
					? createBuiltinExtensions(
							deps.settings,
							() => (self?.appliedConfig ?? initialConfig).codemodeMode,
							sessionMcpOptions(agentDir, sessionManager, deps.settings),
							(id) => self?.featureState[id] ?? false,
							() => (self?.appliedConfig ?? initialConfig).mode,
							vmCodemodeHooks,
							() => (self?.appliedConfig ?? initialConfig).vmStateMode,
						).filter((ext) => {
							if (ext.name === "todo") return false;
							if (ext.name === "mcp") return subagentConfig.enableMcp;
							return true;
						})
					: createBuiltinExtensions(
							deps.settings,
							() => (self?.appliedConfig ?? initialConfig).codemodeMode,
							sessionMcpOptions(agentDir, sessionManager, deps.settings, fork?.mcpState),
							(id) => self?.featureState[id] ?? false,
							() => (self?.appliedConfig ?? initialConfig).mode,
							vmCodemodeHooks,
							() => (self?.appliedConfig ?? initialConfig).vmStateMode,
						);

			subagentDeps = deps.sessionHost?.spawnSubagent
				? {
						agentDir,
						argonHome: deps.settings.argonHome,
						modelRuntime: deps.modelRuntime,
						getSubagentSettings: () => deps.settings.get().subagents ?? {},
						getParentPermissionMode: () => self?.effectivePermissionMode() ?? deps.settings.permissionModeFor(cwd),
						getParentSessionId: () => self?.state.sessionId ?? "",
						spawnChildSession: (opts) => {
							if (!self || !deps.sessionHost?.spawnSubagent) throw new Error("Subagent host unavailable");
							return deps.sessionHost.spawnSubagent({
								...opts,
								parentBroker: subagentConfig?.parentBroker ?? self.broker,
								parentAllowedDomains: subagentConfig?.parentAllowedDomains ?? self.networkAllowedDomains,
								onParentPolicyChange: (stop) => {
									const listeners = self!.childPolicyListeners;
									listeners.add(stop);
									return () => listeners.delete(stop);
								},
								getParentPermissionMode: () => self?.effectivePermissionMode() ?? deps.settings.permissionModeFor(cwd),
								getParentPromptPermissionMode: () =>
									self?.promptPermissionMode() ?? deps.settings.permissionModeFor(cwd),
								getParentPlanMode: () => self?.currentPlanMode(),
								parentPlanAvailable: Boolean(self?.state.planMode),
							});
						},
						releaseChildSession: (childId) => deps.sessionHost?.releaseSubagent?.(childId),
						captureFork: (input) => {
							if (!self) throw new Error("Parent session unavailable");
							const session = self.session;
							// Preserve extension overrides mid-run. At idle, pi refreshes the model on the public getter.
							const options = session as unknown as { _runSystemPromptOptions?: unknown };
							const promptOptions =
								options._runSystemPromptOptions ??
								session.extensionRunner.createCommandContext().getSystemPromptOptions();
							if (!promptOptions) throw new Error("Cannot capture parent prompt configuration");
							const mcpEntry = session.sessionManager
								.getEntries()
								.findLast((entry) => entry.type === "custom" && entry.customType === "argon.mcp_servers");
							const mcpData =
								mcpEntry?.type === "custom"
									? (mcpEntry.data as { servers?: Record<string, boolean> } | undefined)
									: undefined;
							const request = input.toolCallId && self.isRunning ? self.lastRequestContext : undefined;
							const runStartTimestamp = self.activeRunFirstUserTimestamp;
							const firstUser =
								runStartTimestamp === undefined
									? -1
									: (request?.findIndex(
											(message) =>
												(message as { role?: string; timestamp?: number })?.role === "user" &&
												(message as { timestamp?: number }).timestamp === runStartTimestamp,
										) ?? -1);
							const lastUser =
								firstUser >= 0
									? firstUser
									: (request?.findLastIndex((message) => (message as { role?: string })?.role === "user") ?? -1);
							return {
								...(lastUser >= 0 ? { providerPrefix: structuredClone(request!.slice(0, lastUser)) } : {}),
								...(session.agent.sessionId ? { cacheSessionId: session.agent.sessionId } : {}),
								entries: completedForkBranch(
									input.parentBranch,
									input.toolCallId,
									self.isRunning,
									self.activeRunFirstUserTimestamp,
								),
								promptOptions: structuredClone(promptOptions),
								activeTools: session.getActiveToolNames(),
								toolSchemas: JSON.parse(
									JSON.stringify(
										session.agent.state.tools.map((tool) => ({ name: tool.name, parameters: tool.parameters })),
									),
								) as Array<{ name: string; parameters: unknown }>,
								thinkingLevel: session.thinkingLevel as ThinkingLevel,
								config: structuredClone(self.appliedConfig),
								...(mcpData?.servers ? { mcpServers: structuredClone(mcpData.servers) } : {}),
								...(self.mcp.status
									? {
											mcpState: Object.fromEntries(
												self.mcp.status.servers.map((server) => [
													server.name,
													{ enabled: server.enabled, exposure: server.exposure },
												]),
											),
										}
									: {}),
								...((input.parentModel ?? session.model)
									? {
											modelRef: {
												provider: (input.parentModel ?? session.model)!.provider,
												id: (input.parentModel ?? session.model)!.id,
											},
										}
									: {}),
							};
						},
						confirmProjectAgents: async (names, signal) => {
							if (!self) return false;
							const response = await (subagentConfig?.parentBroker ?? self.broker).request(
								{
									kind: "confirm",
									title: "Allow project subagent definitions?",
									message: `This project defines subagents (${names.join(", ")}). Their instructions will run in isolated sessions.`,
								},
								{ signal, fallback: { confirmed: false } },
							);
							return "confirmed" in response && response.confirmed === true;
						},
					}
				: undefined;
			const parentSubagentExtension =
				subagentDeps && (!isReadOnlyTarget || fork)
					? createAsyncSubagentExtension(subagentDeps, () => {
							if (!self) throw new Error("Session unavailable");
							return self.requireSubagentManager();
						})
					: undefined;

			// Pin the choice and custom path until reload. Tool execution looks up the executable.
			let modelShell: ModelShell | undefined;
			shellHost = {
				get modelShell() {
					modelShell ??= resolveModelShell({
						windowsShell: deps.settings.get().windowsShell,
						shellPath: settingsManager.getShellPath(),
					});
					return modelShell;
				},
				resetShell() {
					modelShell = undefined;
				},
				cwd,
				usesCodexTools: () => self?.session.getActiveToolNames().includes("exec_command") ?? false,
				inPlanMode: () => Boolean(self?.currentPlanMode()?.active),
				settings: deps.settings,
				get commandPrefix() {
					return settingsManager.getShellCommandPrefix();
				},
				mode: () => (self ? self.effectivePermissionMode() : deps.settings.permissionModeFor(cwd)),
				promptMode: () => self?.promptPermissionMode() ?? deps.settings.permissionModeFor(cwd),
				session: () => {
					if (!self) throw new Error("Session not ready");
					return {
						id: self.state.sessionId,
						cwd: self.state.cwd,
						broker: subagentConfig ? subagentConfig.parentBroker : self.broker,
						allowedDomains: subagentConfig ? subagentConfig.parentAllowedDomains : self.networkAllowedDomains,
						extraWritableRoots: [
							...(subagentConfig?.extraWritableRoots ?? []),
							...(self ? self.sessionWritableRoots : []),
						],
					};
				},
			};
			const services = await createAgentSessionServices({
				cwd,
				agentDir,
				modelRuntime: deps.modelRuntime,
				settingsManager,
				resourceLoaderReloadOptions: {
					resolveProjectTrust: resolveReloadTrust,
				},
				// Call guards and argument normalization precede the permission gate; other extensions follow it.
				resourceLoaderOptions: {
					...(subagentConfig && !fork && subagentConfig.enableExtensions === false ? { noExtensions: true } : {}),
					...(subagentConfig && !fork && subagentConfig.enableSkills === false ? { noSkills: true } : {}),
					...(subagentConfig && !fork && Array.isArray(subagentConfig.enableSkills)
						? {
								skillsOverride: (base) => {
									const allow = new Set((subagentConfig.enableSkills as string[]).map((s) => s.toLowerCase()));
									return {
										...base,
										skills: base.skills.filter((skill) => allow.has(skill.name.toLowerCase())),
									};
								},
							}
						: {}),
					...(subagentConfig && !fork
						? {
								noPromptTemplates: true,
								appendSystemPromptOverride: (base) => [...subagentConfig.systemPromptAppendices, ...base],
							}
						: {}),
					extensionFilter: (resource) => {
						extensionIds.set(resource.path, extensionId(resource));
						if (resource.path === "builtin:argon-plan-mode") return true;
						return subagentExtensionFilter?.(resource) ?? defaultEnabled(extensionId(resource), resource.enabled);
					},
					extensionFactories: [
						extensionUi.extension,
						// Guards that block or normalize arguments run before the gate so approval reflects what executes.
						...createPreApprovalExtensions(),
						// pi stops tool_call dispatch at the first block, before approval can prompt.
						createVmCallGuardExtension(),
						permissionExtension,
						createPresetExtension({
							isEnabled: () => (!subagentConfig || Boolean(fork)) && deps.settings.get().presetsEnabled !== false,
							getPreset: () => self?.appliedConfig ?? initialConfig,
							modes: modeRegistry,
						}),
						...(!subagentConfig || fork
							? [
									createFileLinkPromptExtension(),
									createAskExtension(() => {
										if (!self) throw new Error("Session not ready");
										return self.subagentConfig?.parentBroker ?? self.broker;
									}),
								]
							: []),
						...(planAvailable || (fork && subagentConfig?.parentPlanAvailable)
							? [
									createPlanModeExtension(() => {
										if (!self) throw new Error("Session not ready");
										const current = self;
										return {
											state: () => current.state.planMode,
											isStreaming: () => current.session.isStreaming,
											setActive: (active) => current.setPlanMode(active),
											sync: (inject) => current.syncPlanMode(inject),
											installSender: (sender) => {
												current.planSender = sender;
											},
											approve: (toolCallId, plan, planPath, title, signal) =>
												current.broker.request(
													{ kind: "plan_approval", toolCallId, plan, planPath, ...(title ? { title } : {}) },
													{ signal, fallback: { cancelled: true } },
												),
											startFresh: async (plan, planPath, title) => {
												const host = current.requireHost();
												const target = await host.createSession(current.state.cwd, {
													parentSession: current.sessionPath,
												});
												const snap = current.state;
												if (snap.model) await target.setModel(snap.model, deps.modelRuntime).catch(() => {});
												if (snap.thinkingLevel) target.setThinkingLevel(snap.thinkingLevel);
												target.setPermissionMode(snap.permissionMode);
												host.announce(current, target);
												await target.prompt({
													clientMessageId: randomUUID(),
													text: `Implement the approved plan${title ? `: ${title}` : ""}.\nPlan file: ${planPath}\n\n${plan}`,
												});
											},
										};
									}, Boolean(fork)),
								]
							: []),
						...(parentSubagentExtension ? [parentSubagentExtension] : []),
						createSandboxExtension(shellHost),
						...(CODEX_TOOLS_SUPPORTED && supportsCodexTools(deps.settings.support)
							? [
									createCodexToolsExtension(
										shellHost,
										() => (self && !self.disposed ? self.execSessions : undefined),
										!subagentConfig,
										join(agentDir, "bin"),
									),
								]
							: []),
						writeDiffExtension,
						nestedDiffExtension,
						createTurnDiffExtension(turnDiffTracker),
						...(fork
							? [
									{
										name: "argon-fork-prompt",
										hidden: true,
										factory(pi: import("@earendil-works/pi-coding-agent").ExtensionAPI) {
											pi.on("input", () => {
												if (pendingForkPrompt === undefined) return;
												const text = pendingForkPrompt;
												pendingForkPrompt = undefined;
												return { action: "transform", text };
											});
											pi.on("context_with_system", (event) => {
												if (!restoreForkPrefix || forkUserPrompt === undefined) return;
												restoreForkPrefix = false;
												const lastUser = event.messages.findLastIndex((message) => message.role === "user");
												const original = self?.session.agent.state.messages.findLast(
													(message) =>
														message.role === "user" && contentToText(message.content).text === forkUserPrompt,
												);
												const user = original ?? {
													role: "user" as const,
													content: [{ type: "text" as const, text: forkUserPrompt }],
													timestamp: Date.now(),
												};
												const prefix = fork.providerPrefix ?? event.messages.slice(0, Math.max(0, lastUser));
												const hidden = (fork.promptOptions as { hiddenTools?: string[] }).hiddenTools ?? [];
												if (self)
													(self.session as unknown as { _hiddenDeclarations: Set<string> })._hiddenDeclarations =
														new Set(hidden);
												return {
													messages: [
														...(structuredClone(prefix) as typeof event.messages),
														user,
														...(lastUser < 0 ? [] : event.messages.slice(lastUser + 1)),
													],
												};
											});
											pi.on("before_agent_start", (event) => {
												const target = event.systemPromptOptions as unknown as Record<string, unknown>;
												for (const key of Object.keys(target)) delete target[key];
												Object.assign(target, structuredClone(fork.promptOptions));
											});
										},
									},
								]
							: []),
						// Subagent forks copy the parent's provider context up to the current user message.
						{
							name: "argon-request-context",
							hidden: true,
							factory(pi: import("@earendil-works/pi-coding-agent").ExtensionAPI) {
								pi.on("context_with_system", (event) => {
									if (self) self.lastRequestContext = event.messages;
								});
							},
						},
						...builtinFactories,
						...(fork
							? [createGoalExtension()]
							: !isReadOnlyTarget
								? [
										createGoalExtension({
											start: (text) => self!.startGoal(text),
											abort: () => self!.abort(),
											isIdle: () => !self!.goalStartup && !self!.isRunning && self!.session.isIdle,
										}),
									]
								: []),
						...(!subagentConfig || fork || subagentConfig.enableMcp ? [mcp.extension] : []),
						// Registered last so it records the payload after every other extension has rewritten it.
						{
							name: "argon-live-http",
							hidden: true,
							factory(pi: import("@earendil-works/pi-coding-agent").ExtensionAPI) {
								pi.on("before_provider_request", (event, ctx) => {
									self?.liveHttp.recordRequest(event.payload);
									self?.onMainRequestRoute(ctx.model ?? self.session.model);
									return undefined;
								});
								pi.on("after_provider_response", (event) => {
									self?.liveHttp.recordResponse(event.status, event.headers);
								});
							},
						},
					],
				},
			});
			if (!isReadOnlyTarget || fork) {
				skills = new SessionSkills(sessionManager, services.resourceLoader);
				await skills.refreshDisabled(settingsManager, agentDir);
			}
			// AgentSession.reload() otherwise calls loader.reload() without the startup trust callback.
			// Preserve that public SDK option on EVERY reload: newly enabled user extensions must get
			// their project_trust vote before any project extension is imported, not afterwards.
			const reloadResources = services.resourceLoader.reload.bind(services.resourceLoader);
			services.resourceLoader.reload = async (options) => {
				await reloadResources({ ...options, resolveProjectTrust: resolveReloadTrust });
				await skills?.refreshDisabled(settingsManager, agentDir);
			};
			const model =
				subagentConfig?.model ??
				(target.kind === "open" ? legacyAccountModel(sessionManager.getBranch(), deps) : undefined);
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					...(model ? { model } : {}),
					...(subagentConfig?.thinkingLevel
						? {
								thinkingLevel: subagentConfig.thinkingLevel as Parameters<
									typeof createAgentSessionFromServices
								>[0]["thinkingLevel"],
							}
						: {}),
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};

		const sessionManager =
			target.kind === "new"
				? SessionManager.create(
						target.cwd,
						undefined,
						target.parentSession ? { parentSession: target.parentSession } : undefined,
					)
				: target.kind === "subagent"
					? target.config.resumeSessionPath
						? SessionManager.open(target.config.resumeSessionPath, target.config.sessionDir)
						: SessionManager.create(target.config.cwd, target.config.sessionDir)
					: SessionManager.open(target.sessionPath, dirname(target.sessionPath));
		if (target.kind === "new")
			sessionManager.appendCustomEntry(PLAN_MODE_AVAILABLE_ENTRY, {
				available: deps.settings.get().planMode?.enabled ?? true,
			});
		const availabilityEntry = sessionManager
			.getEntries()
			.findLast((entry) => entry.type === "custom" && entry.customType === PLAN_MODE_AVAILABLE_ENTRY);
		const recordedAvailability =
			availabilityEntry?.type === "custom"
				? (availabilityEntry.data as { available?: unknown } | undefined)?.available
				: undefined;
		const planAvailable =
			target.kind !== "subagent" &&
			!(target.kind === "open" && isSubagentSessionPath(target.sessionPath, deps.agentDir)) &&
			(typeof recordedAvailability === "boolean"
				? recordedAvailability
				: (deps.settings.get().planMode?.enabled ?? true));
		if (fork && target.kind === "subagent" && !target.config.resumeSessionPath && fork.entries.length) {
			const path = sessionManager.getSessionFile();
			const header = sessionManager.getHeader();
			if (!path || !header) throw new Error("Cannot create forked session");
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, `${[header, ...fork.entries].map((entry) => JSON.stringify(entry)).join("\n")}\n`, {
				flag: "wx",
				mode: 0o600,
			});
			sessionManager.setSessionFile(path);
		}
		if (fork && target.kind === "subagent" && !target.config.resumeSessionPath) {
			if (fork.mcpServers) sessionManager.appendCustomEntry("argon.mcp_servers", { servers: fork.mcpServers });
			const { entries: _entries, providerPrefix: _providerPrefix, ...snapshot } = fork;
			sessionManager.appendCustomEntry("argon.subagent_fork", snapshot);
		}
		if (target.kind === "new" && target.setup) await target.setup(sessionManager);
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: sessionManager.getCwd(),
			agentDir: deps.agentDir,
			sessionManager,
		});
		const initialConfig = fork
			? (fork.config as ResolvedAgentConfig)
			: deps.agentConfigStore
				? deps.agentConfigStore.get(modeRegistry.list())
				: resolveAgentConfig(defaultAgentConfig(), modeRegistry.list());
		const managed = new ManagedSession(
			runtime,
			mcp,
			extensionUi,
			deps.agentDir,
			subagentConfig
				? subagentConfig.permissionMode
				: (ManagedSession.storedPermissionMode(sessionManager) ??
						deps.settings.permissionModeFor(sessionManager.getCwd())),
			initialConfig,
			deps.resolveProjectTrust,
			projectTrust,
			deps.sessionHost,
			deps.modelRuntime,
			deps.settings,
			trust,
			{
				readOnly: isReadOnlyTarget,
				folderless: deps.isFolderless?.(runtime.cwd) ?? false,
				subagent: subagentConfig,
				extensionIds,
				modeRegistry,
				agentConfigStore: deps.agentConfigStore,
			},
		);
		if (planAvailable)
			managed.state.planMode = {
				active: false,
				planPath: join(deps.settings.argonHome, "plans", `${managed.state.sessionId}.md`),
			};
		self = managed;
		managed.shellHost = shellHost;
		managed.detachParentPolicy = subagentConfig?.onParentPolicyChange?.(() => managed.revokeExecSessions());
		if (!isReadOnlyTarget) managed.skills = skills;
		managed.turnDiffTracker = turnDiffTracker;
		installTurnDiffHook(
			managed.session,
			turnDiffTracker,
			() => managed.state.cwd,
			({ toolCall, context }, parentId) => {
				const { id, name } = toolCall;
				const candidate = managed.pendingToolSources.get(id);
				const call = managed.state.tools[id];
				if (!candidate || call?.name !== name || call.parentToolCallId !== parentId) return;
				// pi 1.10 selects nested calls from the current callable registry after queueing.
				// Direct calls instead use a request snapshot, possibly predating a registry refresh.
				const current = managed.session.getAllTools().find((tool) => tool.name === name);
				if (current?.sourceInfo?.source !== candidate.source) return;
				if (parentId === undefined) {
					const selected = context?.tools?.find((tool) => tool.name === name)?.execute;
					if (
						typeof selected !== "function" ||
						selected !== managed.session.agent.state.tools.find((tool) => tool.name === name)?.execute
					)
						return;
				}
				return () => {
					candidate.confirmed = true;
				};
			},
		);
		bindVmControls();
		managed.subagentDeps = subagentDeps;
		if (!isReadOnlyTarget) managed.state.subagents = [];
		if (subagentDeps && !isReadOnlyTarget) {
			const restoreDeps = subagentDeps;
			managed.subagentManager = new SubagentManager(
				subagentDeps,
				{
					isRunning: () => managed.isRunning,
					lastRunOutcome: () => (managed.lastRunOutcome === "error" ? "error" : managed.lastRunOutcome),
					clearHeldNotices: () => managed.clearPendingHeldNotices(),
					sendNotice: (content, details, opts) => {
						const wake = opts.triggerTurn && !managed.isRunning;
						if (wake) managed.wakingParent++;
						void managed.session
							.sendCustomMessage({ customType: "argon.subagent_notice", content, display: true, details }, opts)
							.catch((error) => log.error("Could not send subagent notice", error))
							.finally(() => {
								if (!wake) return;
								managed.wakingParent--;
								managed.notifyIdleStateChanged();
							});
					},
				},
				(record) => managed.emit({ type: "subagent_changed", subagent: record }),
				(record, result) => managed.persistSubagent(record, result),
				async (record) => {
					const settings = effectiveSubagentSettings(restoreDeps.getSubagentSettings());
					const projectTrusted = managed.appliedProjectTrust === true;
					const agents = await discoverAgents(managed.state.cwd, {
						agentDir: restoreDeps.agentDir,
						projectTrusted,
						customize: settings.customize,
					});
					const agent = findAgent(agents, record.agent, settings.disabled);
					if (agent.enabled === false || isAgentDisabled(agent.name, settings.disabled))
						throw new Error(`Subagent "${agent.name}" is disabled`);
					if (agent.source === "project" && !(await restoreDeps.confirmProjectAgents([agent.name])))
						throw new Error("Project subagent definition was not approved");
					return {
						parentSessionId: managed.sessionId,
						parentBranch: managed.session.sessionManager.getBranch(),
						agent,
						task: record.prompt,
						cwd: managed.state.cwd,
						projectTrusted,
						parentModel: managed.session.model,
						description: record.description,
						origin: record.origin,
						name: record.handle,
						maxTurnsOverride: record.maxTurns,
						background: true,
					};
				},
				(record) => {
					if (!managed.state.subagents?.some((item) => item.id === record.id && item.round === record.round))
						managed.emit({ type: "reset", state: managed.state });
				},
			);
		}
		for (const message of trustErrors) managed.appendDiagnostic({ level: "error", source: "extension", message });
		// A fork shares the parent's provider session id so its requests hit the parent's prompt cache.
		if (fork?.cacheSessionId) managed.session.agent.sessionId = fork.cacheSessionId;
		await managed.bind();
		managed.applyToolSet(initialConfig);
		// With the preset system off Argon stays out of the way, so it does not activate modes either.
		if ((!subagentConfig || fork) && deps.settings.get().presetsEnabled !== false) {
			const mode = modeRegistry.get(initialConfig.mode ?? "classic");
			const ctx = managed.session.extensionRunner?.createCommandContext?.();
			if (mode?.activate && ctx) {
				try {
					await mode.activate(ctx);
				} catch (error) {
					log.warn(`mode "${mode.id}" activate failed: ${error}`);
				}
			}
		}
		if (fork) {
			managed.session.setActiveToolsByName([]);
			managed.session.setActiveToolsByName(fork.activeTools);
			const active = managed.session.getActiveToolNames();
			if (JSON.stringify(active) !== JSON.stringify(fork.activeTools)) {
				await managed.dispose();
				throw new Error("Cannot reproduce the parent tool set in the forked session");
			}
			if (
				fork.toolSchemas &&
				JSON.stringify(
					managed.session.agent.state.tools.map((tool) => ({ name: tool.name, parameters: tool.parameters })),
				) !== JSON.stringify(fork.toolSchemas)
			) {
				await managed.dispose();
				throw new Error("Cannot reproduce the parent tool schemas in the forked session");
			}
		}
		if (subagentConfig && !fork) {
			if (subagentConfig.agent.tools) {
				const allowed = new Set(subagentConfig.agent.tools);
				if (shellHost?.modelShell?.kind === "powershell" && allowed.delete("bash")) allowed.add("powershell");
				const reconciled = new Set(managed.session.getActiveToolNames());
				if (EDIT_TOOLS.some((name) => allowed.has(name))) {
					for (const name of EDIT_TOOLS) allowed.delete(name);
					for (const name of managed.resolvedEditTools) allowed.add(name);
				}
				// Preserve codemode and VM codemode entry tools when the session uses them so
				// prepareLoadout exposes only the allowlisted tools to scripts.
				if (initialConfig.codemodeMode !== undefined) allowed.add("codemode");
				const activeModeInfo = managed.modeRegistry.get(initialConfig.mode);
				for (const req of activeModeInfo?.requiredTools ?? []) allowed.add(req);
				managed.session.setActiveToolsByName(
					managed.session
						.getAllTools()
						.map((tool) => tool.name)
						.filter((name) => {
							const controlled =
								toolFeature(name) || ["bash", "powershell", "exec_command", "write_stdin", "view_image"].includes(name);
							// An allowlist may narrow tools, but cannot reactivate a reconciled feature, editor, or shell.
							return allowed.has(name) && (!controlled || reconciled.has(name));
						}),
				);
			}
		}
		// After binding: session_start handlers (e.g. MCP config loading) can add diagnostics.
		managed.reportDiagnostics(true);
		if (runtime.modelFallbackMessage) {
			managed.appendDiagnostic({ level: "warning", source: "model", message: runtime.modelFallbackMessage });
		}
		return managed;
	}

	get sessionId(): string {
		return this.state.sessionId;
	}

	get sessionPath(): string | undefined {
		return this.state.sessionPath;
	}

	get isRunning(): boolean {
		return this.state.status === "running";
	}

	get hasActiveSubagents(): boolean {
		return this.subagentManager?.hasActive ?? false;
	}

	/** The outbox batches for 200 ms, then pi may await setup before agent_start. */
	get hasPendingContinuation(): boolean {
		return this.wakingParent > 0 || this.hasPendingExecNotice || !!this.subagentManager?.outbox.hasPending;
	}

	get isStoppingWork(): boolean {
		return this.disposed || this.stoppingRun;
	}

	get isListedRunning(): boolean {
		return this.isRunning || this.hasActiveSubagents;
	}

	get lastRunOutcome(): SessionRunOutcome | undefined {
		return this.state.lastRunOutcome;
	}

	/** Interactions (asks, approvals, extension dialogs) are waiting for the user. */
	get awaitingInput(): boolean {
		return this.state.pendingInteractions.length > 0;
	}

	get isReadOnly(): boolean {
		return this.readOnly;
	}

	get hasClients(): boolean {
		return this.clientCount > 0;
	}

	get canIdleUnload(): boolean {
		return (
			!this.readOnly &&
			!this.hasClients &&
			!this.execSessions.hasActive &&
			!this.execSessions.hasCompletions &&
			this.isIdleForChanges() &&
			!this.trustRefresh &&
			!this.shutdownRequested &&
			!this.awaitingInput &&
			this.state.queue.steering.length === 0 &&
			this.state.queue.followUp.length === 0 &&
			!this.state.retry &&
			!this.hasActiveSubagents &&
			!this.hasPendingContinuation &&
			!!this.sessionPath &&
			existsSync(this.sessionPath)
		);
	}

	/** Client attach/detach and local work that can start or finish without a session event. */
	onIdleStateChanged(listener: () => void): () => void {
		this.idleStateListeners.add(listener);
		return () => this.idleStateListeners.delete(listener);
	}

	private notifyIdleStateChanged(): void {
		for (const listener of this.idleStateListeners) listener();
	}

	onClientDetached(listener: () => void): () => void {
		this.clientDetachListeners.add(listener);
		return () => this.clientDetachListeners.delete(listener);
	}

	/** Expose this read-only child session as a handle for `runSubagent`. */
	asSubagentHandle(): ChildSessionHandle {
		const session = this.session;
		return {
			sessionId: this.sessionId,
			sessionPath: this.sessionPath,
			modelLabel: session.model ? `${session.model.provider}/${session.model.id}` : undefined,
			thinkingLevel: session.thinkingLevel,
			setSessionName: (name: string) => {
				session.setSessionName(name);
				this.emit({ type: "name_changed", name });
			},
			runPrompt: (text, options) => this.runSubagentPrompt(text, options),
			steer: async (text: string) => {
				await session.steer(text);
			},
			abort: () => this.abort(),
		};
	}

	private async runSubagentPrompt(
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
	}> {
		let turns = 0;
		let wrapUpSent = false;
		let turnLimitReached = false;
		let toolUses = 0;
		const activeTools = new Map<string, string>();
		let peakTokens = 0;
		let sumInputOutput = 0;
		let settled = false;
		let resolveSettled!: () => void;
		const settledPromise = new Promise<void>((resolve) => {
			resolveSettled = resolve;
		});

		const unsubscribe = this.session.subscribe((event) => {
			if (event.type === "message_end") {
				const usage = (event.message as { usage?: { totalTokens?: unknown; input?: unknown; output?: unknown } })
					?.usage;
				if (typeof usage?.totalTokens === "number") peakTokens = Math.max(peakTokens, usage.totalTokens);
				if (typeof usage?.input === "number") sumInputOutput += usage.input;
				if (typeof usage?.output === "number") sumInputOutput += usage.output;
				const currentTokens = peakTokens > 0 ? peakTokens : sumInputOutput;
				if (currentTokens > 0) options.onTokens?.(currentTokens);
			}
			if (event.type === "tool_execution_start") {
				toolUses++;
				const display = describeToolCall(event.toolName, event.args);
				const activity = `${event.toolName}: ${display.summary ?? ""}`.trimEnd();
				activeTools.set(event.toolCallId, activity);
				options.onActivity?.({ toolUses, activity });
			}
			if (event.type === "tool_execution_end") {
				activeTools.delete(event.toolCallId);
				options.onActivity?.({ activity: [...activeTools.values()].at(-1) });
			}
			if (event.type === "turn_end") {
				turns++;
				options.onActivity?.({ turns });
				if (turns === options.maxTurns && !wrapUpSent) {
					wrapUpSent = true;
					void this.session
						.steer("You have reached the turn limit. Stop starting new work, wrap up and give your final report now.")
						.catch(() => undefined);
				} else if (turns >= options.maxTurns + 3) {
					turnLimitReached = true;
					void this.abort().catch(() => undefined);
				}
			}
			if (event.type === "agent_settled") {
				settled = true;
				resolveSettled();
			}
		});

		const startIndex = this.session.sessionManager.getBranch().length;

		try {
			let handled = false;
			await this.session.prompt(text, {
				expandPromptTemplates: false,
				preflightResult: (disposition) => {
					handled = disposition === "handled";
				},
			});
			if (handled) throw new Error("Subagent input was handled by an extension before a run started");
			if (!settled) await settledPromise;
		} finally {
			this.execSessions.stopAll();
			unsubscribe();
		}

		const lastAssistant = [...this.session.messages]
			.reverse()
			.find((m) => (m as { role?: string }).role === "assistant") as
			| { content?: unknown; stopReason?: string; errorMessage?: string }
			| undefined;
		const content = lastAssistant
			? contentToText(lastAssistant.content as string | { type: string; text?: string }[] | undefined).text.trim()
			: "";

		return {
			content,
			stopReason: lastAssistant?.stopReason,
			errorMessage: lastAssistant?.errorMessage,
			tokens: peakTokens > 0 ? peakTokens : sumInputOutput,
			branch: this.session.sessionManager.getBranch().slice(startIndex),
			turnLimitReached,
		};
	}

	private get session(): AgentSession {
		return this.runtime.session;
	}

	snapshot(): SessionSnapshot {
		return { state: this.state, seq: this.seq };
	}

	/** Events after `sinceSeq`, or undefined when the buffer no longer covers that range. */
	eventsSince(sinceSeq: number): SessionEventEnvelope[] | undefined {
		if (sinceSeq > this.seq || sinceSeq < this.replayOmittedThrough) return undefined;
		if (sinceSeq === this.seq) return [];
		const first = this.buffer[0];
		if (!first || first.seq > sinceSeq + 1) return undefined;
		return this.buffer.filter((envelope) => envelope.seq > sinceSeq);
	}

	subscribe(listener: (envelope: SessionEventEnvelope) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	/**
	 * Subscribe a client connection. Call it synchronously right after `clientSnapshot()`, which hands
	 * out the notifications nobody has seen yet (see SessionSnapshot.notifications).
	 */
	subscribeClient(listener: (envelope: SessionEventEnvelope) => void): () => void {
		if (this.disposed) throw new RequestError("not_found", `Session not loaded: ${this.sessionId}`);
		const unsubscribe = this.subscribe(listener);
		this.clientCount++;
		this.notifyIdleStateChanged();
		let done = false;
		return () => {
			if (done) return;
			done = true;
			this.clientCount--;
			unsubscribe();
			this.notifyIdleStateChanged();
			for (const cb of [...this.clientDetachListeners]) cb();
		};
	}

	clientSnapshot(): SessionSnapshot {
		// Only recent ones: a toast about something long past would be confusing.
		const cutoff = Date.now() - UNDELIVERED_NOTIFICATION_TTL_MS;
		const notifications = this.undeliveredNotifications.filter(({ at }) => at >= cutoff).map(({ event }) => event);
		this.undeliveredNotifications = [];
		return notifications.length > 0 ? { ...this.snapshot(), notifications } : this.snapshot();
	}

	/** Drop diagnostics from extensions and model fallbacks; resource problems are kept while they last. */
	clearDiagnostics(): void {
		this.setDiagnostics(this.state.diagnostics.filter((d) => d.source === "resources"));
	}

	// -------------------------------------------------------------------------
	// Commands
	// -------------------------------------------------------------------------

	refreshProjectTrust(reloadConfig = false): Promise<void> {
		this.configReloadPending ||= reloadConfig;
		this.trustRefreshPending = true;
		return this.applyPendingProjectTrust();
	}

	get configRefreshPending(): boolean {
		return this.configReloadPending || this.reloading || this.trustRefresh !== undefined;
	}

	private applyPendingProjectTrust(): Promise<void> {
		if (this.trustRefresh) return this.trustRefresh;
		if (!this.canRefreshProjectTrust()) return Promise.resolve();

		this.trustRefresh = Promise.resolve().then(async () => {
			try {
				while (this.canRefreshProjectTrust()) {
					this.trustRefreshPending = false;
					const settings = this.runtime.services.settingsManager;
					let next = await this.resolveProjectTrust(
						this.runtime.cwd,
						settings.getDefaultProjectTrust(),
						this.trust.extensions,
						(message) => this.appendDiagnostic({ level: "error", source: "extension", message }),
					);
					if (this.configReloadPending || next.trusted !== this.appliedProjectTrust) {
						this.configReloadPending = false;
						settings.setProjectTrusted(next.trusted);
						this.appliedProjectTrust = undefined;
						try {
							await this.reload();
							next = this.trust.decision ?? next;
						} catch (error) {
							this.configReloadPending = true;
							throw error;
						}
					} else {
						this.reportDiagnostics();
					}
					this.appliedProjectTrust = next.trusted;
					this.emit({ type: "project_trust_changed", trust: next.info });
				}
			} catch (error) {
				this.trustRefreshPending = true;
				throw error;
			} finally {
				this.trustRefresh = undefined;
				this.notifyIdleStateChanged();
			}
		});
		this.notifyIdleStateChanged();
		return this.trustRefresh;
	}

	private canRefreshProjectTrust(): boolean {
		return this.trustRefreshPending && this.isIdleForChanges();
	}

	get canChangePackages(): boolean {
		return this.isIdleForChanges() && !this.trustRefresh;
	}

	private isIdleForChanges(): boolean {
		return (
			!this.disposed &&
			!this.isRunning &&
			!this.session.isStreaming &&
			!this.state.compacting &&
			!this.reloading &&
			this.promptPreflights === 0
		);
	}

	resumeAfterRegister(): void {
		this.resumePendingChanges();
	}

	private resumePendingChanges(): void {
		if (this.shutdownRequested && this.isIdleForChanges()) {
			if (this.sessionHost?.shutdown?.(this)) this.shutdownRequested = false;
			return;
		}
		if (this.toolSetPending && this.isIdleForChanges()) this.applyToolSet();
		if (this.skillPromptPending && this.isIdleForChanges()) {
			this.skillPromptPending = false;
			if (this.skills?.apply()) {
				// pi rebuilds the base prompt when the tool list is set. Don't restart extensions or disturb a live turn.
				this.session.setActiveToolsByName(this.session.getActiveToolNames());
				this.reportSkills();
			}
		}
		if (!this.trustRefreshPending || this.trustRefresh) return;
		void this.applyPendingProjectTrust().catch((error: unknown) => {
			log.error("could not refresh project trust", error);
			this.emit({ type: "notification", level: "error", message: `Could not refresh project trust: ${error}` });
		});
	}

	private cachePromptResult(id: string, result: Promise<PromptDisposition>): void {
		this.promptResults.set(id, result);
		if (this.promptResults.size > IDEMPOTENCY_CACHE_SIZE) {
			const oldest = this.promptResults.keys().next().value;
			if (oldest !== undefined) this.promptResults.delete(oldest);
		}
	}

	prompt(params: {
		clientMessageId: string;
		text: string;
		images?: ImageData[];
		streamingBehavior?: "steer" | "followUp";
	}): Promise<PromptDisposition> {
		const existing = this.promptResults.get(params.clientMessageId);
		if (existing) return existing;

		return this.startPromptRun(params.clientMessageId, (preflightResult) => {
			const send = () =>
				this.titleInput.run({ text: params.text }, () =>
					this.session.prompt(params.text, {
						source: "rpc",
						images: params.images?.map(({ data, mimeType }) => ({ type: "image", data, mimeType })),
						streamingBehavior: this.session.isStreaming ? (params.streamingBehavior ?? "followUp") : undefined,
						preflightResult,
					}),
				);
			return params.images?.length && params.text.startsWith("/")
				? this.commandImages.run(params.images, send)
				: send();
		});
	}

	private async startGoal(text: string): Promise<PromptDisposition> {
		const startup = new AbortController();
		this.goalStartup = startup;
		const images = this.commandImages.getStore();
		try {
			return await this.startPromptRun(randomUUID(), async (preflightResult) => {
				if (startup.signal.aborted) return;
				await this.session.prompt(text, {
					source: "rpc",
					expandPromptTemplates: false,
					images: images?.map(({ data, mimeType }) => ({ type: "image", data, mimeType })),
					preflightResult: (disposition) => {
						// During authentication pi has no active run for abort() to cancel. Replay
						// the stop as soon as pi owns this run, before its first provider call.
						if (startup.signal.aborted && disposition === "started") void this.session.abort();
						preflightResult(disposition);
					},
				});
			});
		} finally {
			this.goalStartup = undefined;
		}
	}

	private startPromptRun(
		clientMessageId: string,
		start: (preflightResult: (disposition: PromptDisposition) => void) => Promise<void>,
	): Promise<PromptDisposition> {
		const result = this.applyPendingProjectTrust().then(
			() =>
				new Promise<PromptDisposition>((resolve, reject) => {
					let answered = false;
					this.promptPreflights++;
					this.notifyIdleStateChanged();
					const finishPreflight = () => {
						if (answered) return;
						answered = true;
						this.promptPreflights--;
						this.resumePendingChanges();
						this.notifyIdleStateChanged();
					};
					start((disposition) => {
						finishPreflight();
						resolve(disposition);
					})
						.then(() => {
							if (answered) return;
							finishPreflight();
							resolve("handled");
						})
						.catch((error: unknown) => {
							const message = error instanceof Error ? error.message : String(error);
							if (answered) this.emit({ type: "notification", level: "error", message });
							else {
								finishPreflight();
								reject(error);
							}
						});
				}),
		);
		this.cachePromptResult(clientMessageId, result);
		result.catch(() => this.promptResults.delete(clientMessageId));
		return result;
	}

	/** Start or steer a delegation directly from a user mention. */
	mentionSubagent(params: {
		clientMessageId: string;
		target: string;
		text: string;
	}): Promise<{ disposition: "started" | import("@argon/shared").SubagentSteerDisposition; subagentId: string }> {
		const existing = this.mentionResults.get(params.clientMessageId);
		if (existing) return existing;
		if (!params.clientMessageId || !params.target?.trim() || !params.text?.trim())
			return Promise.reject(new RequestError("bad_request", "clientMessageId, target and text are required"));
		const result = (async () => {
			await this.applyPendingProjectTrust();
			const manager = this.requireSubagentManager();
			const record = manager.resolve(params.target);
			if (record) return { disposition: await manager.steer(params.target, params.text), subagentId: record.id };
			const deps = this.subagentDeps;
			if (!deps) throw new RequestError("bad_request", "Subagent host unavailable");
			const projectTrusted = this.appliedProjectTrust === true;
			const settings = effectiveSubagentSettings(deps.getSubagentSettings());
			const agents = await discoverAgents(this.state.cwd, {
				agentDir: deps.agentDir,
				projectTrusted,
				customize: settings.customize,
			});
			const agent = findAgent(agents, params.target, settings.disabled);
			if (agent.enabled === false || isAgentDisabled(agent.name, settings.disabled))
				throw new Error(`Subagent "${agent.name}" is disabled`);
			if (agent.source === "project" && !(await deps.confirmProjectAgents([agent.name])))
				throw new Error("Project subagent definition was not approved");
			const run = manager.start({
				parentSessionId: this.sessionId,
				parentBranch: this.session.sessionManager.getBranch(),
				agent,
				task: params.text,
				cwd: this.state.cwd,
				projectTrusted,
				parentModel: this.session.model,
				description: params.text.trim().split(/\s+/).slice(0, 5).join(" "),
				origin: "mention",
				background: true,
			});
			await this.session.sendCustomMessage(
				{
					customType: "argon.subagent_notice",
					content: `User started @${run.record.handle}: ${params.text}`,
					display: true,
					details: { subagent: { event: "started", subagentIds: [run.record.id] } },
				},
				{ triggerTurn: false },
			);
			return { disposition: "started" as const, subagentId: run.record.id };
		})();
		this.mentionResults.set(params.clientMessageId, result);
		if (this.mentionResults.size > IDEMPOTENCY_CACHE_SIZE)
			this.mentionResults.delete(this.mentionResults.keys().next().value!);
		void result.catch(() => this.mentionResults.delete(params.clientMessageId));
		return result;
	}

	async continueTurn(params: { clientMessageId: string }): Promise<PromptDisposition> {
		const existing = this.promptResults.get(params.clientMessageId);
		if (existing) return existing;
		if (this.isRunning || this.session.isStreaming) throw new Error("Wait for the current turn to finish");
		const last = this.session.sessionManager
			.getBranch()
			.findLast(
				(entry) => entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant"),
			);
		if (
			last?.type !== "message" ||
			last.message.role !== "assistant" ||
			(last.message.stopReason !== "error" && last.message.stopReason !== "aborted")
		)
			throw new Error("Nothing to continue");
		const reason =
			last.message.stopReason === "aborted"
				? "stopped by the user"
				: (last.message.errorMessage ?? "").split(/\r?\n/)[0]!.slice(0, 200);
		return this.startPromptRun(params.clientMessageId, (started) => {
			const run = this.session.sendCustomMessage(
				{
					customType: "argon.continue",
					content: `<system-reminder>The previous model request was interrupted (${reason}). Continue the task from where you left off. Changes already made by earlier tool calls in this turn are still in place; check the current state before redoing anything.</system-reminder>`,
					display: false,
				},
				{ triggerTurn: true },
			);
			started("started");
			return run;
		});
	}

	async editMessage(params: { itemId: string; text: string; clientMessageId: string }): Promise<PromptDisposition> {
		// A retried request must not branch a second time.
		const existing = this.promptResults.get(params.clientMessageId);
		if (existing) return existing;
		if (this.isRunning || this.session.isStreaming) throw new Error("Wait for the current turn to finish");
		const entryId = this.userEntryIdFor(params.itemId);
		if (!entryId) throw new Error("That message is no longer in this branch");
		// The edited message branches off its parent, so the original (and its images) leave the
		// model's context. Read them first and send them again with the new text.
		const images = this.getImages({ itemId: entryId });
		const result = await this.session.navigateTree(entryId, {});
		if (result.cancelled) throw new Error("Editing was cancelled by an extension");
		this.rebuildState();
		return this.prompt({
			clientMessageId: params.clientMessageId,
			text: params.text,
			images: images.length > 0 ? images : undefined,
		});
	}

	/**
	 * Session entry id of a user item. History items already use entry ids; live items ("live-N") are
	 * matched by position, since the transcript's user items follow the branch's user messages 1:1.
	 */
	private userEntryIdFor(itemId: string): string | undefined {
		const userEntries = this.session.sessionManager
			.getBranch()
			.filter((entry) => entry.type === "message" && (entry.message as { role?: string }).role === "user");
		if (userEntries.some((entry) => entry.id === itemId)) return itemId;
		const index = this.state.items.filter((item) => item.kind === "user").findIndex((item) => item.id === itemId);
		return index === -1 ? undefined : userEntries[index]?.id;
	}

	/** Check persisted history, including messages outside the active/compacted branch. */
	hasUserMessage(): boolean {
		return this.session.sessionManager
			.getEntries()
			.some((entry) => entry.type === "message" && entry.message.role === "user");
	}

	uploadReferenceText(): string {
		return JSON.stringify(this.session.sessionManager.getEntries());
	}

	getImages(ref: { toolCallId?: string; itemId?: string }): ImageData[] {
		const branch = this.session.sessionManager.getBranch();
		let content: unknown;
		if (ref.toolCallId) {
			const entry = branch.find(
				(e) =>
					e.type === "message" &&
					(e.message as { role?: string; toolCallId?: string }).role === "toolResult" &&
					(e.message as { toolCallId?: string }).toolCallId === ref.toolCallId,
			);
			content = entry?.type === "message" ? (entry.message as { content?: unknown }).content : undefined;
		} else if (ref.itemId) {
			const entryId = this.userEntryIdFor(ref.itemId);
			const entry = entryId ? branch.find((e) => e.id === entryId) : undefined;
			content = entry?.type === "message" ? (entry.message as { content?: unknown }).content : undefined;
		}
		const images = extractImages(content);
		if (images.length > 0) return images;
		return ref.toolCallId ? (this.nestedImages.get(ref.toolCallId) ?? []) : [];
	}

	// -------------------------------------------------------------------------
	// Session tree
	// -------------------------------------------------------------------------

	/** Show the previous/next sibling of a user message, continuing at its latest leaf. */
	async switchBranch(itemId: string, direction: -1 | 1): Promise<void> {
		if (this.isRunning || this.session.isStreaming) throw new Error("Wait for the current turn to finish");
		const entryId = this.userEntryIdFor(itemId);
		if (!entryId) throw new Error("That message is no longer in this branch");
		const siblings = this.userSiblings(entryId);
		const target = siblings[siblings.findIndex((e) => e.id === entryId) + direction];
		if (!target) return;
		const result = await this.session.navigateTree(this.latestLeaf(target.id), {});
		if (result.cancelled) throw new Error("Switching branches was cancelled by an extension");
		this.rebuildState();
	}

	getTree(mode?: { nodeId: string; entryIds: string[] }): SessionTreeSnapshot;
	getTree(mode: "summary"): SessionTreeSummary;
	getTree(mode?: "summary" | { nodeId: string; entryIds: string[] }): SessionTreeSummary {
		const snapshot = projectSessionTree(
			this.session.sessionManager.getTree(),
			this.session.sessionManager.getLeafId(),
			this.sessionId,
			mode,
		);
		for (const node of snapshot.nodes) {
			for (const step of node.steps) {
				if (step.kind === "llm_call" && this.liveHttp.has(step.entryId)) {
					step.hasLiveHttp = true;
				}
			}
		}
		return snapshot;
	}

	getContextBreakdown(): ContextBreakdownSnapshot {
		const modeId = this.appliedConfig.mode ?? "classic";
		const modeInfo = this.modeRegistry.get(modeId);
		const tools = this.session.getAllTools().map((tool) => {
			const namespace = tool.namespace?.name;
			const rawSource = toolSourceHint(tool.sourceInfo?.source) ?? "extension";
			return {
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters,
				namespace,
				source: namespace?.startsWith("mcp__") ? "mcp" : rawSource,
				exposure: tool.exposure,
			};
		});
		return buildContextBreakdown({
			sessionId: this.sessionId,
			contextUsage: this.session.getContextUsage(),
			systemPrompt: this.session.systemPrompt ?? "",
			agentsFiles: this.session.resourceLoader.getAgentsFiles().agentsFiles,
			skills: this.session.resourceLoader.getSkills().skills,
			allTools: tools,
			activeToolNames: this.session.getActiveToolNames(),
			branchEntries: this.session.sessionManager.getBranch(),
			compactionSettings: this.session.settingsManager.getCompactionSettings(this.session.model),
			mode: {
				id: modeId,
				label: modeInfo?.label ?? modeId,
			},
		});
	}

	getLiveHttpExchange(entryId: string): LiveHttpExchange | null {
		return this.liveHttp.get(entryId);
	}

	async navigateToEntry(params: {
		targetId: string;
		toLatestLeaf?: boolean;
		summarize?: boolean;
		customInstructions?: string;
		label?: string;
	}): Promise<{ cancelled: boolean; editorText?: string; activeLeafId: string | null }> {
		if (this.isRunning || this.session.isStreaming) throw new Error("Wait for the current turn to finish");
		if (!this.session.sessionManager.getEntry(params.targetId)) {
			throw new Error("Target entry no longer exists in this session");
		}
		const target = params.toLatestLeaf ? this.latestLeaf(params.targetId) : params.targetId;
		const result = await this.session.navigateTree(target, {
			summarize: params.summarize,
			customInstructions: params.customInstructions,
			label: params.label,
		});
		if (!result.cancelled) {
			this.rebuildState();
		}
		return {
			cancelled: result.cancelled,
			...(result.editorText !== undefined ? { editorText: result.editorText } : {}),
			activeLeafId: this.session.sessionManager.getLeafId(),
		};
	}

	setEntryLabel(entryId: string, label?: string): void {
		if (!this.session.sessionManager.getEntry(entryId)) {
			throw new Error("Target entry no longer exists in this session");
		}
		const normalized = label?.trim() || undefined;
		this.session.sessionManager.appendLabelChange(entryId, normalized);
	}

	/**
	 * Where a fork before a user message starts: the entry to branch from (undefined: the message is
	 * the first one, so the fork is an empty session) and the message text for the composer.
	 */
	forkPoint(itemId: string): { leafId: string | undefined; text: string } {
		const entryId = this.userEntryIdFor(itemId);
		const entry = entryId ? this.session.sessionManager.getEntry(entryId) : undefined;
		if (entry?.type !== "message") throw new Error("That message is no longer in this branch");
		const { text } = contentToText((entry.message as { content?: never }).content);
		return { leafId: entry.parentId ?? undefined, text };
	}

	/** Current leaf, for cloning the branch (undefined: nothing to copy yet). */
	get leafId(): string | undefined {
		return this.session.sessionManager.getLeafId() ?? undefined;
	}

	/**
	 * Write the branch ending at `leafId` to a new session file and return its path. Uses a separate
	 * SessionManager: createBranchedSession() switches the manager it runs on to the new file.
	 */
	branchToNewFile(leafId: string | null | undefined): string | undefined {
		if (!leafId) return undefined;
		const file = this.session.sessionFile;
		if (!file) throw new Error("This session has not been saved yet");
		const path = SessionManager.open(file, dirname(file)).createBranchedSession(leafId);
		// pi writes a session file only once it has an assistant message; a branch without one is
		// equivalent to a new empty session (callers create one).
		return path && existsSync(path) ? path : undefined;
	}

	private userSiblings(entryId: string): { id: string; timestamp: string }[] {
		const manager = this.session.sessionManager;
		const entry = manager.getEntry(entryId);
		if (!entry) return [];
		const candidates = entry.parentId
			? manager.getChildren(entry.parentId)
			: manager.getTree().map((node) => node.entry);
		return candidates
			.filter((e) => e.type === "message" && (e.message as { role?: string }).role === "user")
			.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
	}

	/** Follow the most recent child down to a leaf. */
	private latestLeaf(entryId: string): string {
		const manager = this.session.sessionManager;
		let current = entryId;
		for (;;) {
			const children = manager.getChildren(current);
			const latest = children.reduce<(typeof children)[number] | undefined>(
				(best, child) => (!best || child.timestamp > best.timestamp ? child : best),
				undefined,
			);
			if (!latest) return current;
			current = latest.id;
		}
	}

	private computeUserBranches(): (BranchPoint | null)[] {
		return this.session.sessionManager
			.getBranch()
			.filter((e) => e.type === "message" && (e.message as { role?: string }).role === "user")
			.map((entry) => {
				const siblings = this.userSiblings(entry.id);
				return siblings.length > 1
					? { index: siblings.findIndex((s) => s.id === entry.id), count: siblings.length }
					: null;
			});
	}

	private emitBranches(): void {
		const next = this.computeUserBranches();
		if (JSON.stringify(next) === JSON.stringify(this.state.userBranches ?? [])) return;
		this.emit({ type: "branches_changed", userBranches: next });
	}

	/** Drop held subagent notices from pi's pending next-turn queue. */
	private clearPendingHeldNotices(): void {
		const queued = (
			this.session as unknown as {
				_pendingNextTurnMessages?: Array<{
					customType?: string;
					details?: { subagent?: { event?: string; held?: boolean } };
				}>;
			}
		)._pendingNextTurnMessages;
		if (!queued) return;
		for (let i = queued.length - 1; i >= 0; i--) {
			const message = queued[i];
			if (
				message?.customType === "argon.subagent_notice" &&
				message.details?.subagent?.event === "results" &&
				message.details.subagent.held
			)
				queued.splice(i, 1);
		}
	}

	/** After the session's history changed underneath (tree navigation): send everyone a fresh state. */
	private rebuildState(): void {
		// pi queues nextTurn custom messages outside the session tree. Drop held results from the old
		// branch before restoring the selected branch, or they would leak across navigation.
		this.clearPendingHeldNotices();
		this.resetFromSession();
		this.emit({ type: "reset", state: this.state });
	}

	private readonly autoTitle: AutoTitleController | undefined;
	private readonly titleInput = new AsyncLocalStorage<{ text?: string }>();
	private readonly originalTitleInputs = new WeakMap<object, string>();

	private firstValidUserEntry(): { entryId: string; text: string } | undefined {
		for (const entry of this.session.sessionManager.getBranch()) {
			if (entry.type !== "message" || entry.message.role !== "user") continue;
			const content = entry.message.content;
			const text =
				typeof content === "string"
					? content
					: Array.isArray(content)
						? content
								.flatMap((part) => (part.type === "text" && typeof part.text === "string" ? [part.text] : []))
								.join("\n")
						: "";
			const trimmed = (this.originalTitleInputs.get(entry.message) ?? text).trim();
			if (trimmed) return { entryId: entry.id, text: trimmed };
		}
		return undefined;
	}

	onMainRequestRoute(model: TitleModel | undefined): void {
		if (!this.autoTitle || this.state.name) return;
		const first = this.firstValidUserEntry();
		if (first) this.autoTitle.onMainRequestModel(first.entryId, model);
	}

	private requireHost(): ExtensionSessionHost {
		if (!this.sessionHost) throw new Error("Switching sessions is not available");
		return this.sessionHost;
	}

	private async switchTo(
		load: () => Promise<ManagedSession>,
		withSession: ((ctx: ReturnType<AgentSession["createReplacedSessionContext"]>) => Promise<void>) | undefined,
	): Promise<{ cancelled: boolean }> {
		try {
			const target = await load();
			this.requireHost().announce(this, target);
			if (withSession) await withSession(target.session.createReplacedSessionContext());
			return { cancelled: false };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.emit({ type: "notification", level: "error", message: `Could not switch sessions: ${message}` });
			return { cancelled: true };
		}
	}

	clearQueue(): { steering: string[]; followUp: string[] } {
		// pi emits queue_update, which reaches clients as queue_updated.
		const { steering, followUp } = this.session.clearQueue();
		return { steering: [...steering], followUp: [...followUp] };
	}

	async abort(): Promise<void> {
		// pi captures aborted before awaiting extension agent_settled hooks; stop can race that await.
		if (this.isRunning) this.stoppingRun = true;
		this.autoTitle?.cancel("disposed");
		this.goalStartup?.abort();
		this.broker.cancelParent();
		this.abortVmActive?.("Session aborted");
		await this.session.abort();
	}

	async setModel(ref: ModelRef, modelRuntime: ModelRuntime, pool?: string): Promise<void> {
		const model = modelRuntime.getModel(ref.provider, ref.id);
		if (!model) throw new Error(`Model not found: ${ref.provider}/${ref.id}`);
		await this.session.setModel(model);
		this.refreshToolSet();
		this.emit({ type: "model_changed", model: { provider: ref.provider, id: ref.id }, pool });
		this.emitThinkingState();
		this.autoTitle?.syncBranch(this.firstValidUserEntry()?.entryId, Boolean(this.state.name));
		this.emitContextUsage();
	}

	compact(customInstructions?: string): void {
		if (this.state.compacting) throw new Error("Already compacting");
		// Runs in the background: summarizing can take longer than a request. pi reports progress and
		// failures (compaction_end with errorMessage) as events, then rethrows; the rethrow is only logged.
		void this.session.compact(customInstructions?.trim() || undefined).catch((error: unknown) => {
			log.debug(`compaction ended with error: ${error instanceof Error ? error.message : String(error)}`);
		});
	}

	setThinkingLevel(level: ThinkingLevel): void {
		this.session.setThinkingLevel(level as Parameters<AgentSession["setThinkingLevel"]>[0]);
		this.emitThinkingState();
	}

	private applyToolSet(config = this.pendingConfig ?? this.appliedConfig): void {
		const previousMode = this.modeRegistry.get(this.appliedConfig.mode ?? "classic");
		const nextMode = this.modeRegistry.get(config.mode ?? "classic");
		const settings = this.settings?.get();
		const enabled = settings?.presetsEnabled !== false;
		const modeChanged = previousMode?.id !== nextMode?.id;
		const deactivate = this.presetsEnabled && (!enabled || modeChanged);
		// Initial activation is awaited separately after binding.
		const activate = enabled && (this.presetsEnabled === false || modeChanged);
		this.presetsEnabled = enabled;

		this.appliedConfig = config;
		this.pendingConfig = undefined;
		this.toolSetPending = false;

		if (deactivate && previousMode?.deactivate) {
			const ctx = this.session.extensionRunner?.createCommandContext?.();
			if (ctx)
				void Promise.resolve(previousMode.deactivate(ctx)).catch((error: unknown) => {
					log.warn(`mode "${previousMode.id}" deactivate failed: ${error}`);
				});
		}

		const active = this.session.getActiveToolNames();
		const allTools = this.session.getAllTools();
		const registered = allTools.map(({ name }) => name);
		const hasCodexTool = (name: string) =>
			allTools.some(
				(tool) =>
					tool.name === name && tool.sourceInfo?.source === "builtin" && tool.sourceInfo.path === "builtin:codex-tools",
			);
		const owned = nextMode?.ownsTools ?? false;
		const availability = this.settings
			? webSearchAvailability(
					this.settings,
					this.session.model,
					this.session.extensionRunner?.createCommandContext?.()?.modelRegistry,
				)
			: { search: false, urlContext: false };
		const features = reconcileFeatures({
			imagegen:
				!!this.settings &&
				imagegenAvailable(this.settings, this.session.extensionRunner?.createCommandContext?.()?.modelRegistry),
			compact: RESPONSES_COMPACTION_APIS.some((api) => api === this.session.model?.api),
			search: availability.search,
			codexSearch: settings?.webSearch?.mode === "codex",
			enabled,
			owned,
			overrides: config.features,
			registered,
			compactRegistered: this.state.loadedExtensions?.includes("builtin:codex-compact") ?? false,
		});
		this.featureState = features.state;
		const managed = enabled && !owned;
		// A non-forked role can require the standard shell contract (e.g. Explore).
		// Do not translate that allowlist into a grant for a different tool.
		const roleTools = !this.subagentConfig?.fork && this.subagentConfig?.agent.tools;
		const unified =
			config.shellTool === "exec_command" &&
			(!roleTools || (roleTools.includes("exec_command") && roleTools.includes("write_stdin"))) &&
			["exec_command", "write_stdin"].every(hasCodexTool);
		const wantsImage = config.tools?.include?.includes("view_image") && this.session.model?.input?.includes("image");
		const missingReadReplacement =
			config.shellTool === "exec_command" && (!unified || (wantsImage && !hasCodexTool("view_image")));
		const include = (config.tools?.include ?? []).filter(
			(name) => name !== "view_image" || (wantsImage && hasCodexTool(name)),
		);
		const exclude = (config.tools?.exclude ?? []).filter((name) => name !== "read" || !missingReadReplacement);
		const editTool = config.editTool && config.editTool !== "auto" ? config.editTool : "edit";
		if (managed && editTool !== "none") {
			const chosenAvailable =
				editTool === "apply_patch"
					? registered.includes("apply_patch")
					: registered.includes("edit") || registered.includes("write");
			const otherAvailable =
				editTool === "apply_patch"
					? registered.includes("edit") || registered.includes("write")
					: registered.includes("apply_patch");
			if (!chosenAvailable && otherAvailable && !this.editFallbackWarnings.has(editTool)) {
				this.editFallbackWarnings.add(editTool);
				this.appendDiagnostic({
					level: "warning",
					source: "extension",
					message: `Editing tool ${editTool} is not registered; falling back to ${editTool === "apply_patch" ? "edit / write" : "apply_patch"}.`,
				});
			}
		}

		if (managed && config.shellTool !== undefined && !["bash", "none", "exec_command"].includes(config.shellTool))
			log.warn(`Unknown shell tool "${config.shellTool}"; using bash`);

		const shellKind = this.shellHost?.modelShell?.kind ?? "bash";
		const resolvedShellTool =
			config.shellTool === "none"
				? "none"
				: config.shellTool === "exec_command" && unified
					? "exec_command"
					: shellKind;

		const baselineActive = presetBaseline(active, registered, this.presetAddedTools, this.presetRemovedTools);
		// Restore the logical shell slot before applying preset includes and exclusions.
		if (process.platform === "win32" && baselineActive.delete("powershell")) baselineActive.add("bash");
		if (
			(!managed || config.shellTool === undefined) &&
			shellKind === "powershell" &&
			baselineActive.delete("bash") &&
			registered.includes(shellKind)
		)
			baselineActive.add(shellKind);

		const next = managed
			? activeToolNames(baselineActive, {
					codemode: config.codemodeMode !== undefined,
					editTool,
					shellTool: config.shellTool === undefined ? undefined : resolvedShellTool,
					registered,
					requiredTools: nextMode?.requiredTools,
					include,
					exclude,
				})
			: [...baselineActive];
		this.resolvedEditTools = next.filter((name) => EDIT_TOOLS.some((tool) => tool === name));
		const nextSet = new Set(next);
		// Track the actual preset delta (including mode wrappers, shell and editing tools).
		// Undo it once on handoff, before the new owner activates. Features reconcile independently.
		this.presetAddedTools.clear();
		this.presetRemovedTools.clear();
		if (managed) {
			for (const name of nextSet) if (!baselineActive.has(name)) this.presetAddedTools.add(name);
			for (const name of baselineActive) if (!nextSet.has(name)) this.presetRemovedTools.add(name);
		}
		for (const feature of MODEL_FEATURES)
			for (const name of feature.tools) {
				if (
					this.featureState[feature.id] &&
					registered.includes(name) &&
					(feature.id !== "web-search" ||
						(settings?.webSearch?.mode === "codex" ? name === "web_run" : name !== "web_run")) &&
					(name !== "url_context" || availability.urlContext)
				)
					nextSet.add(name);
				else nextSet.delete(name);
			}
		next.splice(0, next.length, ...nextSet);
		if (
			(!managed && deactivate) ||
			!["exec_command", "write_stdin"].every((name) => nextSet.has(name) && hasCodexTool(name))
		)
			this.execSessions.stopAll();
		if (next.length !== active.length || next.some((name, index) => name !== active[index]))
			this.session.setActiveToolsByName(next);
		if (activate && nextMode?.activate) {
			const ctx = this.session.extensionRunner?.createCommandContext?.();
			if (ctx)
				void Promise.resolve(nextMode.activate(ctx)).catch((error: unknown) => {
					log.warn(`mode "${nextMode.id}" activate failed: ${error}`);
				});
		}
	}

	refreshToolSet(): void {
		this.toolSetPending = true;
		if (this.isIdleForChanges()) this.applyToolSet();
	}

	reloadAgentConfig(): void {
		if (!this.agentConfigStore) return;
		// Applied at the next idle point (applyToolSet), so mode hooks see the real previous mode and a running
		// turn keeps a consistent prompt / codemode / tool set.
		this.pendingConfig = this.agentConfigStore.get(this.modeRegistry.list());
		this.refreshToolSet();
	}

	getAvailableTools(): AvailableToolInfo[] {
		return this.session.getAllTools().map((tool) => {
			const namespace = tool.namespace?.name;
			const rawSource = toolSourceHint(tool.sourceInfo?.source) ?? "extension";
			const source = namespace?.startsWith("mcp__") ? "mcp" : rawSource;
			let parametersJson: string | undefined;
			try {
				if (tool.parameters && typeof tool.parameters === "object") {
					const json = JSON.stringify(tool.parameters, null, 2);
					parametersJson = json.length > 16_000 ? `${json.slice(0, 16_000)}\n… [truncated]` : json;
				}
			} catch {
				// Extension schemas may not be JSON-serializable.
			}
			const sourcePath = tool.sourceInfo?.path;
			return {
				name: tool.name,
				feature: toolFeature(tool.name),
				description: tool.description,
				source,
				exposure: tool.exposure,
				...(parametersJson ? { parametersJson } : {}),
				...(typeof sourcePath === "string" && sourcePath ? { sourcePath } : {}),
				...(namespace ? { namespace } : {}),
			};
		});
	}

	getModelFeatures() {
		const settings = this.settings?.get();
		const availability = this.settings
			? webSearchAvailability(
					this.settings,
					this.session.model,
					this.session.extensionRunner?.createCommandContext?.()?.modelRegistry,
				)
			: { search: false };
		const { scope } = reconcileFeatures({
			imagegen:
				!!this.settings &&
				imagegenAvailable(this.settings, this.session.extensionRunner?.createCommandContext?.()?.modelRegistry),
			compact: RESPONSES_COMPACTION_APIS.some((api) => api === this.session.model?.api),
			search: availability.search,
			codexSearch: settings?.webSearch?.mode === "codex",
			enabled: settings?.presetsEnabled !== false,
			owned: this.modeRegistry.get(this.appliedConfig.mode ?? "classic")?.ownsTools ?? false,
			overrides: this.appliedConfig.features,
			registered: this.session.getAllTools().map((tool) => tool.name),
			compactRegistered: true,
		});
		return MODEL_FEATURES.map((feature) => ({ ...feature, inScope: scope[feature.id] }));
	}

	getRegisteredModes(): AgentModeInfo[] {
		return this.modeRegistry.list();
	}

	private currentPlanMode(): { active: boolean; planPath: string } | undefined {
		return this.subagentConfig?.getParentPlanMode?.() ?? this.state.planMode;
	}

	private syncPlanMode(inject = false): void {
		if (!this.state.planMode) return;
		const entry = this.session.sessionManager
			.getBranch()
			.findLast((item) => item.type === "custom" && item.customType === PLAN_MODE_ENTRY);
		const active = entry?.type === "custom" && (entry.data as { active?: unknown } | undefined)?.active === true;
		if (this.state.planMode.active !== active) {
			this.emit({ type: "plan_mode_changed", planMode: { ...this.state.planMode, active } });
			if (inject)
				this.planSender?.(
					active
						? planInstructions(this.state.planMode!.planPath)
						: "Plan Mode is off. The earlier read-only restrictions no longer apply.",
				);
		}
	}

	setPlanMode(active: boolean): void {
		if (this.readOnly || !this.state.planMode) throw new Error("Plan Mode is unavailable in this session.");
		if (typeof active !== "boolean") throw new Error("Invalid Plan Mode state.");
		if (this.state.planMode.active === active) return;
		this.session.sessionManager.appendCustomEntry(PLAN_MODE_ENTRY, { active });
		this.emit({ type: "plan_mode_changed", planMode: { ...this.state.planMode, active } });
		this.planSender?.(
			active
				? planInstructions(this.state.planMode!.planPath)
				: "Plan Mode is off. The earlier read-only restrictions no longer apply.",
		);
	}

	setSkillEnabled(path: string, enabled: boolean): void {
		if (!this.skills || this.reloading) throw new RequestError("conflict", "Session skills unavailable");
		if (!this.skills.setEnabled(path, enabled)) return;
		this.skillPromptPending = true;
		this.resumePendingChanges();
		this.reportSkills();
	}

	private reportSkills(): void {
		if (!this.skills) return;
		const skills = this.skills.list();
		if (JSON.stringify(skills) !== JSON.stringify(this.state.skills)) this.emit({ type: "skills_changed", skills });
	}

	setPermissionMode(mode: PermissionMode): void {
		const normalized = normalizePermissionMode(mode);
		if (!normalized) throw new Error(`Invalid permissionMode: "${String(mode)}"`);
		this.emit({ type: "permission_mode_changed", mode: normalized });
		// Stored in the session file, so reopening the session restores it.
		this.session.sessionManager.appendCustomEntry(PERMISSION_ENTRY, { mode: normalized });
	}

	/** The permission mode last chosen in this session, if any (see setPermissionMode). */
	static storedPermissionMode(sessionManager: SessionManager): PermissionMode | undefined {
		const entries = sessionManager.getEntries();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i] as { type?: string; customType?: string; data?: { mode?: unknown } };
			if (entry.type === "custom" && entry.customType === PERMISSION_ENTRY) {
				return normalizePermissionMode(entry.data?.mode);
			}
		}
		return undefined;
	}

	rename(name: string): void {
		this.autoTitle?.cancel("manual_rename");
		this.session.setSessionName(name);
	}

	/** Same set pi's RPC `get_commands` returns. */
	listCommands(): SlashCommand[] {
		const session = this.session;
		const commands: SlashCommand[] = [];
		for (const command of session.extensionRunner.getRegisteredCommands()) {
			commands.push({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				origin: originLabel(command.sourceInfo.source),
				completesArguments: Boolean(command.getArgumentCompletions),
			});
		}
		for (const template of session.promptTemplates) {
			commands.push({
				name: template.name,
				description: template.description,
				source: "prompt",
				origin: originLabel(template.sourceInfo.source),
				completesArguments: false,
			});
		}
		for (const skill of session.resourceLoader.getSkills().skills) {
			commands.push({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				origin: originLabel(skill.sourceInfo.source),
				completesArguments: false,
			});
		}
		return commands;
	}

	async completeCommand(name: string, argumentPrefix: string): Promise<CompletionItem[]> {
		const command = this.session.extensionRunner
			.getRegisteredCommands()
			.find((candidate) => candidate.invocationName === name);
		if (!command?.getArgumentCompletions) return [];
		try {
			const items = (await command.getArgumentCompletions(argumentPrefix)) ?? [];
			return items.map((item) => ({ value: item.value, label: item.label, description: item.description }));
		} catch (error) {
			log.warn(`argument completion for /${name} failed`, error);
			return [];
		}
	}

	completeFile(textBeforeCursor: string): Promise<FileCompletion | undefined> {
		// Bounded: a slow fd on a huge tree must not hold the request.
		return completeFile(textBeforeCursor, this.state.cwd, this.agentDir, AbortSignal.timeout(5000)).catch(
			() => undefined,
		);
	}

	/** Returns an error message, or undefined on success. */
	mcpAction(params: {
		server: string;
		action: McpAction | "exposure";
		exposure?: McpExposure;
	}): Promise<string | undefined> {
		const statusKey = `mcp-signin:${params.server}`;
		const ui: McpSignInUi = {
			status: (title, message) => this.emit({ type: "status_entry", key: statusKey, text: `${title}: ${message}` }),
			redirectUrl: async (title, url, signal) => {
				const response = await this.broker.request(
					{ kind: "oauth", title, url },
					{ signal, fallback: { cancelled: true } },
				);
				return "value" in response ? response.value : undefined;
			},
		};
		const running = this.mcp.run({ ...params, ui }).finally(() => {
			if (this.state.statusEntries.some((entry) => entry.key === statusKey)) {
				this.emit({ type: "status_entry", key: statusKey, text: undefined });
			}
		});
		if (params.action !== "signin") return running;
		// A sign-in waits for the browser and can outlast a request, so it runs on its own; its pending
		// `oauth` interaction lives in the session like any other, and the outcome comes as a notification.
		void running.then((error) =>
			this.emit(
				error
					? { type: "notification", level: error === "Sign-in cancelled." ? "info" : "error", message: error }
					: { type: "notification", level: "info", message: `Signed in to MCP server "${params.server}"` },
			),
		);
		return Promise.resolve(undefined);
	}

	setReportedEditorText(text: string): void {
		this.updateEditorText(text);
	}

	tuiAction(id: string, revision: number, action: TuiAction): TuiActionResult {
		return this.broker.tuiAction(id, revision, action);
	}

	respond(interactionId: string, response: InteractionResponse): boolean {
		return this.broker.respond(interactionId, response);
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		this.notifyIdleStateChanged();
		this.autoTitle?.cancel("disposed");
		this.goalStartup?.abort();
		this.commandImages.disable();
		this.idleStateListeners.clear();
		this.detachParentPolicy?.();
		clearTimeout(this.execTimer);
		await this.execSessions.dispose();
		this.liveHttp.clear();
		this.turnDiffTracker?.close();
		await this.subagentManager?.dispose();
		this.clearDisplayCache();
		if (this.settings) sandboxFor(this.settings).attribution.forget(this.state.sessionId);
		this.broker.cancelAll();
		this.disposeWidgets();
		this.unsubscribe?.();
		await this.trustRefresh?.catch(() => undefined);
		// AgentSessionRuntime.dispose() emits session_shutdown (needed by MCP to close child processes).
		await this.runtime.dispose();
		this.listeners.clear();
	}

	// -------------------------------------------------------------------------
	// Internals
	// -------------------------------------------------------------------------

	callExtension(namespace: string, method: string, params: unknown): Promise<unknown> {
		return this.extensionUi.call(namespace, method, params);
	}

	getExtensionClientModule(
		namespace: string,
		kind?: Methods["extensions.clientModule"]["params"]["kind"],
	): Methods["extensions.clientModule"]["result"] {
		return this.extensionUi.clientModule(namespace, kind);
	}

	private async bind(): Promise<void> {
		const session = this.session;
		// Subscribe before binding so events from session_start handlers are not lost.
		this.unsubscribe = session.subscribe((event) => this.handlePiEvent(event));
		this.extensionUi.onEvent((event) => this.emit(event));
		this.mcp.onStatus((mcp) => this.emit({ type: "mcp_changed", mcp }));
		this.resetFromSession();
		const ui = createUIBridge(this.subagentConfig?.parentBroker ?? this.broker, (event) => this.emit(event));
		this.disposeWidgets = ui.disposeWidgets;
		this.updateEditorText = ui.setReportedEditorText;
		await session.bindExtensions({
			uiContext: ui,
			// pi tells extensions to guard custom components with `ctx.mode === "tui"`; Argon renders them
			// (decisions D27). Custom editors remain unsupported.
			mode: "tui",
			shutdownHandler: () => {
				this.shutdownRequested = true;
				this.resumePendingChanges();
			},
			commandContextActions: {
				waitForIdle: () => session.waitForIdle(),
				newSession: async (options) =>
					this.switchTo(
						() =>
							this.requireHost().createSession(this.state.cwd, {
								parentSession: options?.parentSession,
								setup: options?.setup,
							}),
						options?.withSession,
					),
				fork: async (entryId, options) =>
					this.switchTo(async () => {
						const entry = this.session.sessionManager.getEntry(entryId);
						if (!entry) throw new Error(`Entry ${entryId} not found`);
						const leafId = options?.position === "at" ? entryId : entry.parentId;
						const path = this.branchToNewFile(leafId);
						return path
							? this.requireHost().openSession(path)
							: this.requireHost().createSession(this.state.cwd, { parentSession: this.sessionPath });
					}, options?.withSession),
				navigateTree: async (targetId, options) => {
					const result = await session.navigateTree(targetId, options);
					if (!result.cancelled) this.rebuildState();
					return { cancelled: result.cancelled };
				},
				switchSession: async (sessionPath, options) =>
					this.switchTo(() => this.requireHost().openSession(sessionPath), options?.withSession),
				reload: async () => {
					await this.reload();
				},
			},
			onError: (error) => {
				log.warn(`[extension] ${error.extensionPath} (${error.event}): ${error.error}`);
				const message = `Extension error in ${error.extensionPath}: ${error.error}`;
				this.appendDiagnostic({ level: "error", source: "extension", message, path: error.extensionPath });
				this.emit({
					type: "notification",
					level: "error",
					message,
				});
			},
		});
		this.reportLoadedExtensions();
		this.reportSkills();
	}

	private reportLoadedExtensions(): void {
		const { extensions, warnings } = this.session.resourceLoader.getExtensions();
		const ids = [
			...new Set(
				extensions.flatMap(({ path }) => {
					const id = this.extensionIds.get(path) ?? (path.startsWith("builtin:") ? path : undefined);
					return id ? [id] : [];
				}),
			),
		].sort();
		// A replaceable extension can load but decline registration when another package owns its tool or command.
		const tools = this.session.getAllTools();
		const hasBuiltinTool = (name: string, path: string) =>
			tools.some(
				({ name: toolName, sourceInfo }) =>
					toolName === name && sourceInfo?.source === "builtin" && sourceInfo.path === path,
			);
		const hasBuiltinCommand = (name: string, path: string) =>
			this.session.extensionRunner
				.getRegisteredCommands()
				.some(
					({ invocationName, sourceInfo }) =>
						invocationName === name && sourceInfo.source === "builtin" && sourceInfo.path === path,
				);
		const builtinSubagentTools = hasBuiltinTool("Agent", "builtin:subagent");
		// pi 1.10 omits conflicting replaceable extensions before binding. Only replacements
		// produce a warning keyed by the omitted builtin path; disabled extensions do not.
		const yielded = new Set<string>();
		for (const { path } of warnings ?? []) {
			if (path.startsWith("builtin:") && !ids.includes(path)) yielded.add(path);
		}
		if (ids.includes("builtin:subagent") && !builtinSubagentTools) yielded.add("builtin:subagent");
		if (ids.includes("builtin:todo") && !hasBuiltinTool("update_plan", "builtin:todo")) yielded.add("builtin:todo");
		if (
			ids.includes("builtin:goal") &&
			(!hasBuiltinTool("update_goal", "builtin:goal") || (!this.readOnly && !hasBuiltinCommand("goal", "builtin:goal")))
		)
			yielded.add("builtin:goal");
		const yieldedBuiltins = yielded.size ? [...yielded].sort() : undefined;
		if (
			JSON.stringify(ids) !== JSON.stringify(this.state.loadedExtensions) ||
			builtinSubagentTools !== this.state.builtinSubagentTools ||
			JSON.stringify(yieldedBuiltins) !== JSON.stringify(this.state.yieldedBuiltins)
		)
			this.emit({ type: "extensions_loaded", ids, builtinSubagentTools, yieldedBuiltins });
	}

	private async reload(): Promise<void> {
		if (this.reloading) throw new Error("Session is already reloading");
		this.reloading = true;
		this.notifyIdleStateChanged();
		try {
			this.disposeWidgets();
			// Extensions re-register and republish after reload.
			this.extensionUi.clear();
			for (const namespace of Object.keys(this.state.extensionStates ?? {}))
				this.emit({ type: "extension_state_changed", namespace });
			for (const { key } of this.state.widgets) this.emit({ type: "widget_changed", key });
			this.clearDisplayCache();
			this.shellHost?.resetShell?.();
			await this.session.reload();
			this.clearDisplayCache();
			const previousState = this.state;
			const previousDisplay = JSON.stringify([this.state.items, this.state.tools]);
			this.resetFromSession(false);
			if (previousDisplay !== JSON.stringify([this.state.items, this.state.tools]))
				this.emit({ type: "reset", state: this.state });
			else this.state = previousState;
			this.reportLoadedExtensions();
			this.reportSkills();
			if (!this.trustRefresh && this.trust.decision) {
				this.appliedProjectTrust = this.trust.decision.trusted;
				this.emit({ type: "project_trust_changed", trust: this.trust.decision.info });
			}
			this.applyToolSet();
			this.hasReloaded = true;
			this.reportDiagnostics(true);
		} finally {
			this.reloading = false;
			this.resumePendingChanges();
			this.notifyIdleStateChanged();
		}
	}

	private reportDiagnostics(readSettings = false): void {
		for (const diagnostic of this.runtime.takeUnreportedDiagnostics()) {
			log.warn(`[pi] ${diagnostic.type}: ${diagnostic.message}`);
		}
		if (readSettings) {
			this.settingsDiagnostics = this.runtime.services.settingsManager.drainErrors().map(({ scope, path, error }) => ({
				type: "warning",
				message: path
					? `Invalid settings file ${path}: ${error.message}`
					: `Invalid ${scope} settings: ${error.message}`,
				path,
			}));
		}
		const loader = this.session.resourceLoader;
		const extensions = loader.getExtensions();
		// The runtime's startup diagnostics are fixed. The loader reflects the latest reload.
		const resources: { type: string; message: string; path?: string }[] = [
			...(this.hasReloaded ? [] : this.runtime.diagnostics),
			...this.settingsDiagnostics,
			...extensions.errors.map(({ path, error }) => ({ type: "error", message: error, path })),
			...(extensions.warnings ?? []).map(({ path, warning }) => ({ type: "warning", message: warning, path })),
			...loader.getSkills().diagnostics,
			...loader.getPrompts().diagnostics,
			...loader.getThemes().diagnostics,
			...this.session.extensionRunner.getCommandDiagnostics(),
			...this.session.extensionRunner.getShortcutDiagnostics(),
		];
		const next = new Map<string, SessionDiagnostic>();
		const added: SessionDiagnostic[] = [];
		for (const { type, message, path } of resources) {
			const level = type === "error" ? "error" : "warning";
			const key = JSON.stringify([level, message, path]);
			if (next.has(key)) continue;
			const existing = this.resourceDiagnostics.get(key);
			const diagnostic = existing ?? this.createDiagnostic({ level, source: "resources", message, path });
			next.set(key, diagnostic);
			if (!existing) added.push(diagnostic);
		}
		this.resourceDiagnostics = next;
		// Keep surviving entries in chronological order, including those from other sources.
		const ids = new Set([...next.values()].map(({ id }) => id));
		const retained = this.state.diagnostics.filter(({ source, id }) => source !== "resources" || ids.has(id));
		this.setDiagnostics([...retained, ...added]);
	}

	private createDiagnostic(diagnostic: Omit<SessionDiagnostic, "id">): SessionDiagnostic {
		return { ...diagnostic, id: String(++this.diagnosticCounter) };
	}

	/** A repeat of an earlier extension/model problem is folded into it (counted, moved to the end). */
	private appendDiagnostic(diagnostic: Omit<SessionDiagnostic, "id">): void {
		const current = this.state.diagnostics;
		const index = current.findIndex(
			(d) =>
				d.source !== "resources" &&
				d.source === diagnostic.source &&
				d.level === diagnostic.level &&
				d.message === diagnostic.message &&
				d.path === diagnostic.path,
		);
		if (index === -1) {
			this.setDiagnostics([...current, this.createDiagnostic(diagnostic)]);
			return;
		}
		const previous = current[index]!;
		const folded = { ...previous, count: (previous.count ?? 1) + 1 };
		this.setDiagnostics([...current.slice(0, index), ...current.slice(index + 1), folded]);
	}

	private setDiagnostics(diagnostics: SessionDiagnostic[]): void {
		const next = diagnostics.slice(-MAX_DIAGNOSTICS);
		const current = this.state.diagnostics;
		if (current.length === next.length && next.every((entry, i) => entry === current[i])) return;
		this.emit({ type: "diagnostics_changed", diagnostics: next });
	}

	private clearDisplayCache(): void {
		for (const row of this.toolViews.values()) for (const timer of Object.values(row.timers)) clearTimeout(timer);
		this.toolViews.clear();
		this.pendingToolSources.clear();
		this.noticeViews.clear();
	}

	private renderToolView(toolCallId: string, slot: "call" | "result", partial = false, publish = true): void {
		const row = this.toolViews.get(toolCallId);
		if (!row) return;
		clearTimeout(row.timers[slot]);
		delete row.timers[slot];
		row.lastRender[slot] = Date.now();
		const key = `tool:${row.name}:${slot}`;
		const lines = this.displayRenderer.render(key, () => {
			const context = {
				...displayHints,
				args: row.args,
				toolCallId,
				cwd: this.state.cwd,
				executionStarted: row.executionStarted,
				argsComplete: true,
				expanded: true,
				isPartial: partial,
				isError: row.isError,
				durationMs: partial ? undefined : row.durationMs,
				showImages: false,
				outputPad: 0,
				state: row.state,
				lastComponent: row.components[slot],
				invalidate: () => this.scheduleToolView(toolCallId, slot),
			};
			const component =
				slot === "call"
					? row.renderers.renderCall?.(row.args, displayTheme, context)
					: row.result &&
						row.renderers.renderResult?.(row.result, { expanded: true, isPartial: partial }, displayTheme, context);
			row.components[slot] = component;
			return component;
		});
		const view = { ...row.view };
		if (lines === undefined) delete view[slot];
		else view[slot] = lines;
		if (JSON.stringify(view) === JSON.stringify(row.view)) return;
		row.view = view;
		if (publish) this.emit({ type: "tool_view", toolCallId, view });
	}

	private scheduleToolView(toolCallId: string, slot: "call" | "result"): void {
		const row = this.toolViews.get(toolCallId);
		if (!row || row.timers[slot] || this.disposed) return;
		row.timers[slot] = setTimeout(
			() => {
				if (this.toolViews.get(toolCallId) !== row || !this.state.tools[toolCallId]) return;
				this.renderToolView(toolCallId, slot, row.partial);
			},
			Math.max(1, 200 - (Date.now() - (row.lastRender[slot] ?? 0))),
		);
	}

	private startToolView(
		toolCallId: string,
		name: string,
		args: unknown,
		executionStarted = true,
		publish = true,
	): void {
		const cached = this.toolViews.get(toolCallId);
		if (cached) {
			if (executionStarted && !cached.executionStarted) {
				cached.args = args;
				cached.executionStarted = true;
				this.renderToolView(toolCallId, "call", false, publish);
			}
			return;
		}
		const runner = this.session.extensionRunner;
		const definition = this.session.getToolDefinition(name);
		const renderers = this.displayRenderer.guard(`tool:${name}:resolver`, () =>
			runner.resolveToolRenderers(name, () => definition),
		);
		if (!renderers?.renderCall && !renderers?.renderResult) return;
		// Built-in renderers duplicate Argon's dedicated cards. A replacement definition or resolver
		// supplied by an extension is intentional and takes precedence over that default.
		const special = new Set([
			"read",
			"write",
			"edit",
			"bash",
			"powershell",
			"grep",
			"find",
			"ls",
			"apply_patch",
			"web_run",
			"web_search",
			"url_context",
			"codex_imagegen",
			"codemode",
			"exec",
			"wait",
			"run_code",
		]);
		const sourceInfo = this.session.getAllTools().find((tool) => tool.name === name)?.sourceInfo;
		const overridden =
			sourceInfo !== undefined &&
			sourceInfo.source !== "builtin" &&
			sourceInfo.source !== "sdk" &&
			sourceInfo.path !== "<inline:argon-sandbox>";
		const resolvedOverride =
			renderers.renderCall !== definition?.renderCall || renderers.renderResult !== definition?.renderResult;
		if (special.has(name) && !overridden && !resolvedOverride) return;
		this.toolViews.set(toolCallId, {
			name,
			args,
			executionStarted,
			renderers,
			state: {},
			components: {},
			timers: {},
			lastRender: {},
			view: {},
			partial: false,
			isError: false,
		});
		this.renderToolView(toolCallId, "call", false, publish);
	}

	private decorateMessage(item: TranscriptItem | undefined, message: unknown): TranscriptItem | undefined {
		if (item?.kind !== "notice" || item.variant !== "custom") return item;
		if (!this.noticeViews.has(item.id)) {
			const renderer = this.session.extensionRunner.getMessageRenderer(item.title);
			this.noticeViews.set(
				item.id,
				renderer
					? this.displayRenderer.render(`message:${item.title}`, () =>
							renderer(
								message as Parameters<typeof renderer>[0],
								{ ...displayHints, expanded: true, outputPad: 0 },
								displayTheme,
							),
						)
					: undefined,
			);
		}
		const lines = this.noticeViews.get(item.id);
		return lines === undefined ? item : { ...item, lines };
	}

	private projectDisplayHistory(entries: SessionEntry[]) {
		const history = projectHistory(entries, this.toolSourceResolver());
		for (const entry of entries) {
			if (entry.type === "custom") {
				if (
					entry.customType === TURN_DIFF_ENTRY ||
					entry.customType === TOOL_SOURCES_ENTRY ||
					entry.customType === NESTED_READS_ENTRY
				)
					continue;
				const renderer = this.session.extensionRunner.getEntryRenderer(entry.customType);
				if (!renderer) continue;
				if (!this.noticeViews.has(entry.id))
					this.noticeViews.set(
						entry.id,
						this.displayRenderer.render(`entry:${entry.customType}`, () =>
							renderer(entry, { ...displayHints, expanded: true }, displayTheme),
						),
					);
				const lines = this.noticeViews.get(entry.id);
				if (lines !== undefined)
					history.items.push({
						kind: "notice",
						variant: "custom",
						id: entry.id,
						title: entry.customType,
						text: "",
						lines,
						timestamp: Date.parse(entry.timestamp),
					});
			} else if (entry.type === "custom_message" || (entry.type === "message" && entry.message.role === "custom")) {
				const index = history.items.findIndex((item) => item.id === entry.id);
				if (index < 0) continue;
				const message =
					entry.type === "message"
						? entry.message
						: { ...entry, role: "custom", timestamp: Date.parse(entry.timestamp) };
				history.items[index] = this.decorateMessage(history.items[index], message)!;
			}
		}
		const order = new Map(entries.map((entry, i) => [entry.id, i]));
		history.items.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
		return history;
	}

	// Read the current registry at translation time so extension registration and reloads are reflected.
	private toolSourceResolver(): (name: string) => string | undefined {
		const sources = new Map(this.session.getAllTools().map(({ name, sourceInfo }) => [name, sourceInfo.source]));
		return (name) => sources.get(name);
	}

	/** pi defers creating a file until a user/assistant message; a direct @mention also needs durability. */
	private persistSubagent(
		record: import("@argon/shared").SubagentRecord,
		result?: import("./subagent/manager.ts").PersistedResult,
	): void {
		const manager = this.session.sessionManager;
		manager.appendCustomEntry("argon.subagent", { record, ...(result ? { result } : {}) });
		const path = manager.getSessionFile();
		const header = manager.getHeader();
		if (!path || !manager.isPersisted() || !header || existsSync(path)) return;
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `${[header, ...manager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n")}\n`, {
			flag: "wx",
			mode: 0o600,
		});
		// Reopen through pi's public API so future appendCustomEntry calls append normally.
		manager.setSessionFile(path);
	}

	/** Rebuild the full state from the session tree (on load). */
	private resetFromSession(rebuildSubagents = true): void {
		this.execSessions.invalidateBriefing();
		const session = this.session;
		for (const row of this.toolViews.values()) {
			for (const timer of Object.values(row.timers)) clearTimeout(timer);
			row.timers = {};
		}
		const entries = session.sessionManager.getBranch();
		const history = this.projectDisplayHistory(entries);
		const subagents = rebuildSubagents ? this.subagentManager?.rebuild(foldSubagentEntries(entries)) : undefined;
		const next: SessionState = {
			...this.state,
			sessionId: session.sessionId,
			sessionPath: session.sessionFile,
			name: session.sessionName,
			status: session.isStreaming ? "running" : "idle",
			model: session.model ? { provider: session.model.provider, id: session.model.id } : undefined,
			thinkingLevel: session.thinkingLevel,
			availableThinkingLevels: session.getAvailableThinkingLevels(),
			items: [],
			tools: {},
			turnDiffs: undefined,
			pendingInteractions: this.broker.list(),
			...(subagents ? { subagents } : {}),
		};
		let state = next;
		for (const diff of history.turnDiffs) state = applySessionEvent(state, { type: "turn_diff", diff });
		for (const item of history.items) state = applySessionEvent(state, { type: "item_added", item });
		for (const result of history.toolResults) {
			state = applySessionEvent(state, { type: "tool_ended", ...result });
		}
		for (const [toolCallId, reason] of history.blockedTools) {
			if (state.tools[toolCallId]) state = applySessionEvent(state, { type: "tool_blocked", toolCallId, reason });
		}
		for (const event of history.nestedToolEvents) state = applySessionEvent(state, event);
		// Nested tool rows only exist after both the script and its result have been projected.
		for (const entry of entries) {
			if (entry.type !== "custom" || entry.customType !== "argon.exec_process") continue;
			const record = entry.data as Partial<Extract<SessionEvent, { type: "exec_process" }>> | undefined;
			const process = record?.process;
			if (
				!record?.toolCallId ||
				!process ||
				!Number.isSafeInteger(process.id) ||
				!["exited", "failed", "stopped"].includes(process.status) ||
				typeof process.output !== "string" ||
				!Number.isFinite(process.durationMs) ||
				(process.exitCode !== undefined && !Number.isInteger(process.exitCode))
			)
				continue;
			state = applySessionEvent(state, { type: "exec_process", toolCallId: record.toolCallId, process });
		}
		for (const live of this.execSessions.liveProcesses()) {
			state = applySessionEvent(state, { type: "exec_process", ...live });
		}
		const results = new Map(
			entries.flatMap((entry) =>
				entry.type === "message" && entry.message.role === "toolResult"
					? [[entry.message.toolCallId, entry.message] as const]
					: [],
			),
		);
		for (const tool of Object.values(state.tools)) {
			this.startToolView(
				tool.toolCallId,
				tool.name,
				tool.args,
				tool.status === "done" || tool.status === "error",
				false,
			);
			const row = this.toolViews.get(tool.toolCallId);
			const result = results.get(tool.toolCallId);
			if (row && result && row.historyResult !== result) {
				row.historyResult = result;
				row.result = { content: result.content, details: result.details };
				row.isError = result.isError;
				row.durationMs = result.durationMs;
				row.partial = false;
				this.renderToolView(tool.toolCallId, "result", false, false);
			}
			if (row && Object.keys(row.view).length)
				state = applySessionEvent(state, { type: "tool_view", toolCallId: tool.toolCallId, view: row.view });
		}
		this.state = { ...state, contextUsage: this.readContextUsage(), userBranches: this.computeUserBranches() };
	}

	private readContextUsage(): ContextUsageInfo | undefined {
		const usage = this.session.getContextUsage();
		return usage ? { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent } : undefined;
	}

	private emitContextUsage(): void {
		const usage = this.readContextUsage();
		const current = this.state.contextUsage;
		if (
			usage?.tokens === current?.tokens &&
			usage?.contextWindow === current?.contextWindow &&
			usage?.percent === current?.percent
		) {
			return;
		}
		this.emit({ type: "context_usage_changed", usage });
	}

	/** Through an event, so every client's reducer learns the new levels too (CLAUDE.md boundary 4). */
	private emitThinkingState(): void {
		this.emit({
			type: "thinking_level_changed",
			level: this.session.thinkingLevel,
			availableLevels: this.session.getAvailableThinkingLevels(),
		});
	}

	markDelivered(throughSeq: number): void {
		this.undeliveredNotifications = this.undeliveredNotifications.filter(({ seq }) => seq > throughSeq);
	}

	private emit(event: SessionEvent): void {
		if (
			(event.type === "plan_mode_changed" && event.planMode.active) ||
			(event.type === "permission_mode_changed" && event.mode !== this.state.permissionMode)
		)
			this.revokeExecSessions();
		if ((event.type === "item_added" && event.item.kind !== "assistant") || event.type === "run_settled")
			this.turnDiffTracker?.close();
		if (event.type === "notification" && this.clientCount === 0) {
			this.undeliveredNotifications.push({ event, at: Date.now(), seq: this.seq + 1 });
			if (this.undeliveredNotifications.length > MAX_UNDELIVERED_NOTIFICATIONS) this.undeliveredNotifications.shift();
		}
		this.state = applySessionEvent(this.state, event);
		const envelope: SessionEventEnvelope = { sessionId: this.state.sessionId, seq: ++this.seq, event };
		// Animated custom UIs must not evict unrelated events. Keep only the latest update
		// per interaction; clients needing a removed sequence receive the authoritative snapshot.
		if (event.type === "interaction_updated") {
			const previous = this.buffer.findIndex(
				(entry) => entry.event.type === "interaction_updated" && entry.event.interaction.id === event.interaction.id,
			);
			if (previous !== -1) {
				const removed = this.buffer.splice(previous, 1)[0]!;
				this.replayOmittedThrough = Math.max(this.replayOmittedThrough, removed.seq);
			}
		}
		this.buffer.push(envelope);
		if (this.buffer.length > REPLAY_BUFFER_SIZE) this.buffer.splice(0, this.buffer.length - REPLAY_BUFFER_SIZE);
		for (const listener of this.listeners) {
			try {
				listener(envelope);
			} catch (error) {
				log.error("session listener failed", error);
			}
		}
	}

	private nextItemId(): string {
		return `live-${++this.liveItemCounter}`;
	}

	/** Diff of an executed `write`, for the argon-write-diff extension to store in the result (see write-diff.ts). */
	takeWriteDiff(toolCallId: string): FileDiff[] | undefined {
		const diff = this.writeDiffs.get(toolCallId);
		this.writeDiffs.delete(toolCallId);
		return diff;
	}

	private async previewToolCall(check: ToolCallCheck) {
		// Preview file changes first, in every mode: the tool card shows them while the tool runs.
		const diff = await (check.toolName === "apply_patch"
			? planPatch((check.input as { input?: string } | undefined)?.input ?? "", this.state.cwd).then(patchFileDiffs)
			: previewDiff(check.toolName, check.input, this.state.cwd)
		).catch(() => undefined);
		if (diff) this.emit({ type: "tool_diff", toolCallId: check.toolCallId, diffs: diff });
		return diff;
	}

	private rememberWriteDiff(toolCallId: string, diff: FileDiff[]) {
		this.writeDiffs.set(toolCallId, diff);
		// Results that never arrive (aborted runs) must not accumulate.
		if (this.writeDiffs.size > MAX_PENDING_WRITE_DIFFS) {
			const oldest = this.writeDiffs.keys().next().value;
			if (oldest !== undefined) this.writeDiffs.delete(oldest);
		}
	}

	private async checkToolCall(check: ToolCallCheck): Promise<ToolCallDecision> {
		const diff = await this.previewToolCall(check);
		const decision = await this.decideToolCall(check, diff);
		if (decision.allow && check.toolName === "write" && diff) {
			// The file may have changed while the approval was pending: diff again right before the write.
			const latest = decision.waited
				? ((await previewDiff(check.toolName, check.input, this.state.cwd).catch(() => undefined)) ?? diff)
				: diff;
			if (latest !== diff) this.emit({ type: "tool_diff", toolCallId: check.toolCallId, diffs: latest });
			this.rememberWriteDiff(check.toolCallId, latest);
		}
		return decision.allow ? { allow: true } : { allow: false, reason: decision.reason };
	}

	private effectivePermissionMode(): PermissionMode {
		if (this.currentPlanMode()?.active) return "read-only";
		if (this.subagentConfig?.getParentPermissionMode) {
			const capped = subagentPermissionMode(
				this.subagentConfig.getParentPermissionMode(),
				this.subagentConfig.agent.permissionMode,
			);
			return effectiveMode(capped, this.settings?.support);
		}
		return this.state.permissionMode;
	}

	private promptPermissionMode(): PermissionMode {
		const parent = this.subagentConfig?.getParentPromptPermissionMode?.();
		return parent && this.subagentConfig
			? effectiveMode(subagentPermissionMode(parent, this.subagentConfig.agent.permissionMode), this.settings?.support)
			: this.state.permissionMode;
	}

	private async decideToolCall(
		check: ToolCallCheck,
		diff: FileDiff[] | undefined,
	): Promise<{ allow: true; waited: boolean } | { allow: false; reason: string }> {
		const currentPlan = this.currentPlanMode();
		const result = evaluateToolCall({
			lookupExecLaunch: (id) => this.execSessions.lookupLaunch(id),
			check,
			planMode: currentPlan?.active ? { planPath: currentPlan.planPath } : undefined,
			permissionMode: this.effectivePermissionMode(),
			cwd: this.state.cwd,
			argonHome: this.settings?.argonHome ?? this.agentDir,
			sandboxSupported: this.settings?.support.supported ?? false,
			subagentPolicy: this.subagentConfig?.policy,
			extraWritableRoots: this.subagentConfig?.extraWritableRoots,
			sessionWritableRoots: this.sessionWritableRoots,
			sessionEscalationMode: this.sessionEscalationMode,
			sessionAllowedTools: this.sessionAllowedTools,
			settings: this.settings,
			isVerifiedBuiltin: (toolName, expectedPath) =>
				this.session
					.getAllTools()
					.some(
						(tool) =>
							tool.name === toolName && tool.sourceInfo.source === "builtin" && tool.sourceInfo.path === expectedPath,
					),
		});

		if (result.kind === "allow") return { allow: true, waited: false };
		if (result.kind === "deny") return { allow: false, reason: result.reason };

		const approvalBroker = this.subagentConfig ? this.subagentConfig.parentBroker : this.broker;
		const subagentTag =
			this.subagentConfig && !this.subagentConfig.identity
				? `[${this.subagentConfig.agent.name}${this.subagentConfig.batchIndex ? ` #${this.subagentConfig.batchIndex}` : ""}] `
				: "";
		const onceOnly = ["exec_command", "write_stdin", "view_image"].includes(check.toolName);
		const response = await approvalBroker.request(
			{
				kind: "tool_approval",
				onceOnly: onceOnly || undefined,
				toolCallId: check.toolCallId,
				toolName: `${subagentTag}${check.toolName}`,
				args: check.input,
				diffs: diff,
				suggestedRule: result.suggestedRule,
				unsandboxed: result.unsandboxed || undefined,
				requestedMode: result.requestedMode,
				justification: result.justification,
				sessionGrantLabel: result.sessionGrantLabel,
			},
			{ signal: check.signal, fallback: { decision: "deny", reason: "Cancelled" } },
		);
		const decision = "decision" in response ? response.decision : "deny";
		// A pending approval may outlive a switch into Plan Mode. Recheck against the live overlay
		// before allowing a call or persisting a grant obtained under the previous policy.
		if (!currentPlan?.active && this.currentPlanMode()?.active && decision !== "deny") {
			return this.decideToolCall(check, diff);
		}
		if (!onceOnly && decision === "allow_session" && !this.currentPlanMode()?.active && !currentPlan?.active) {
			const grant = result.sessionGrant;
			if (grant?.kind === "writable_dir") {
				this.sessionWritableRoots.add(grant.dir);
				this.session.sessionManager.appendCustomEntry(SESSION_ALLOW_ENTRY, { writableDir: grant.dir });
			} else if (grant?.kind === "escalation") {
				this.sessionEscalationMode = mergeEscalationMode(this.sessionEscalationMode, grant.mode);
				this.session.sessionManager.appendCustomEntry(SESSION_ALLOW_ENTRY, { escalationMode: grant.mode });
			} else {
				const toolName = grant?.kind === "tool" ? grant.toolName : check.toolName;
				this.sessionAllowedTools.add(toolName);
				this.session.sessionManager.appendCustomEntry(SESSION_ALLOW_ENTRY, { tool: toolName });
			}
		}
		if (
			!onceOnly &&
			decision === "allow_always" &&
			!this.currentPlanMode()?.active &&
			!currentPlan?.active &&
			result.requestedMode !== "full-access"
		) {
			const rule = ("rule" in response && response.rule) || result.suggestedRule;
			if (rule) await this.settings?.addRule(rule).catch((e) => log.warn(`could not save permission rule: ${e}`));
		}
		if (decision === "allow" || decision === "allow_session" || decision === "allow_always") {
			return { allow: true, waited: true };
		}
		const reason = "decision" in response && response.reason ? `Denied by user: ${response.reason}` : "Denied by user";
		this.emit({ type: "tool_blocked", toolCallId: check.toolCallId, reason });
		// pi records the result as a plain error; remember that it was blocked for history replay.
		this.session.sessionManager.appendCustomEntry(TOOL_BLOCKED_ENTRY, { toolCallId: check.toolCallId, reason });
		return { allow: false, reason };
	}

	private finalizePersistedMessage(
		message: Extract<AgentSessionEvent, { type: "message_end" }>["message"],
		metadata?: MessageTiming | (ToolSources & { reads: ReturnType<typeof encodeNestedReads> }),
		itemId?: string,
	): void {
		const manager = this.session.sessionManager;
		// pi normally appends just after message_end. Non-triggering custom notices are
		// appended BEFORE it, sometimes several synchronously, so remember each leaf.
		const atEnd = message.role === "custom" ? manager.getLeafEntry() : undefined;
		queueMicrotask(() => {
			try {
				const matches = (entry: SessionEntry) => {
					if (entry.type === "message") return entry.message === message;
					// pi stores the custom fields, not the message object. Identical text
					// can recur; never take an entry already assigned to another item.
					return (
						message.role === "custom" &&
						entry.type === "custom_message" &&
						entry.customType === message.customType &&
						entry.display === message.display &&
						entry.content === message.content &&
						entry.details === message.details &&
						!this.state.items.some((item) => (item.entryId ?? item.id) === entry.id)
					);
				};
				const leaf = manager.getLeafEntry();
				const entry =
					atEnd && matches(atEnd) ? atEnd : leaf && matches(leaf) ? leaf : manager.getBranch().findLast(matches);
				if (!entry) {
					if (metadata) log.warn("could not persist message metadata: message entry not found");
					return;
				}
				if (metadata && "calls" in metadata) {
					const { reads, ...sources } = metadata;
					if (reads.length)
						manager.appendCustomEntry(NESTED_READS_ENTRY, {
							messageEntryId: entry.id,
							toolCallId: sources.toolCallId,
							reads,
						});
					if (sources.calls.length)
						manager.appendCustomEntry(TOOL_SOURCES_ENTRY, { messageEntryId: entry.id, ...sources });
				} else if (metadata) {
					this.liveHttp.commitToEntry(entry.id);
					manager.appendCustomEntry(MESSAGE_TIMING_ENTRY, { messageEntryId: entry.id, ...metadata });
				}
				if (!itemId || this.disposed) return;
				const existing = this.state.items.findLast((i) => i.id === itemId);
				if (existing && existing.entryId !== entry.id) {
					this.emit({ type: "item_replaced", item: { ...existing, entryId: entry.id } });
				}
				if (message.role === "user" && !this.state.name) {
					const first = this.firstValidUserEntry();
					if (first && first.entryId === entry.id) {
						this.autoTitle?.onFirstUserMessage(first.entryId, first.text);
					}
				}
			} catch (error) {
				log.error("could not finalize persisted message", error);
			}
		});
	}

	private handlePiEvent(event: AgentSessionEvent): void {
		try {
			this.translate(event);
		} catch (error) {
			log.error(`failed to translate pi event ${event.type}`, error);
		}
	}

	private translate(event: AgentSessionEvent): void {
		if (
			(event.type === "message_start" || event.type === "message_end") &&
			(event.message as { customType?: string }).customType === "argon.subagent_mention"
		)
			return;
		switch (event.type) {
			case "turn_end": {
				const stopReason = (event.message as { stopReason?: string } | undefined)?.stopReason;
				this.subagentManager?.outbox.onTurnEnd(stopReason);
				if (stopReason !== "error" && stopReason !== "aborted" && this.session.isStreaming) this.deliverExecNotice();
				return;
			}
			case "agent_start":
				this.execDeliveryPaused = false;
				this.activeRunFirstUserTimestamp = undefined;
				this.subagentManager?.outbox.onRunStart();
				this.currentRunAssistantError = false;
				if (this.state.status !== "running") this.emit({ type: "run_started" });
				return;
			case "agent_settled": {
				this.pendingToolSources.clear();
				this.currentAssistantItemId = undefined;
				this.firstAssistantDeltaAt = undefined;
				const outcome: SessionRunOutcome = event.aborted || this.currentRunAssistantError ? "error" : "completed";
				this.currentRunAssistantError = false;
				this.execDeliveryPaused = event.aborted || outcome === "error";
				this.emit({ type: "run_settled", aborted: event.aborted, outcome });
				this.stoppingRun = false;
				this.subagentManager?.outbox.onSettled();
				this.scheduleExecNotice();
				this.autoTitle?.syncBranch(this.firstValidUserEntry()?.entryId, Boolean(this.state.name));
				this.emitContextUsage();
				this.emitBranches();
				this.resumePendingChanges();
				return;
			}
			case "message_start": {
				const message = event.message as { role: string; timestamp?: number };
				// pi can expand templates and append image hints. Only the starting message
				// belongs to this prompt; later queued messages must not inherit its text.
				const input = this.titleInput.getStore();
				if (message.role === "user" && input?.text !== undefined) {
					this.originalTitleInputs.set(message, input.text);
					delete input.text;
				}
				if (message.role === "user" && this.activeRunFirstUserTimestamp === undefined)
					this.activeRunFirstUserTimestamp = message.timestamp;
				if (message.role === "toolResult") return;
				const id = this.nextItemId();
				const item = this.decorateMessage(messageToItem(message, id, message.role === "assistant"), event.message);
				if (!item) return;
				if (message.role === "assistant") {
					this.currentAssistantItemId = id;
					this.firstAssistantDeltaAt = undefined;
				}
				this.emit({ type: "item_added", item });
				return;
			}
			case "message_update": {
				const itemId = this.currentAssistantItemId;
				if (!itemId) return;
				const update = event.assistantMessageEvent;
				if (["text_delta", "thinking_delta", "toolcall_start", "toolcall_delta"].includes(update.type)) {
					this.firstAssistantDeltaAt ??= Date.now();
				}
				switch (update.type) {
					case "text_delta":
						this.emit({
							type: "assistant_delta",
							itemId,
							contentIndex: update.contentIndex,
							blockType: "text",
							delta: update.delta,
						});
						return;
					case "thinking_delta":
						this.emit({
							type: "assistant_delta",
							itemId,
							contentIndex: update.contentIndex,
							blockType: "thinking",
							delta: update.delta,
						});
						return;
					case "toolcall_start": {
						const block = update.partial.content[update.contentIndex];
						if (block?.type !== "toolCall") return;
						this.emit({
							type: "assistant_delta",
							itemId,
							contentIndex: update.contentIndex,
							blockType: "toolCall",
							delta: "",
							toolCall: { toolCallId: block.id, name: block.name },
						});
						return;
					}
					case "toolcall_delta":
						this.emit({
							type: "assistant_delta",
							itemId,
							contentIndex: update.contentIndex,
							blockType: "toolCall",
							delta: update.delta,
						});
						return;
					default:
						return;
				}
			}
			case "message_end": {
				if (event.message.role === "toolResult") {
					const { toolCallId, toolName, nestedCalls } = event.message;
					const calls: ToolSources["calls"] = [];
					const outputs: { id: string; output: string }[] = [];
					const root = this.state.tools[toolCallId];
					if (root?.recordedSource && root.name === toolName && root.parentToolCallId === undefined)
						calls.push({ id: toolCallId, name: toolName, source: root.recordedSource });
					// pi flattens descendants in start order, retaining the original parent only in live events.
					if (nestedCalls) {
						const parents = new Set([toolCallId]);
						for (const { id, name, status } of nestedCalls.calls) {
							const child = this.state.tools[id];
							if (!child?.parentToolCallId || !parents.has(child.parentToolCallId) || child.name !== name) continue;
							parents.add(id);
							if (
								CODEMODE_WRAPPER_TOOLS.has(toolName) &&
								name === "read" &&
								status === "ok" &&
								child.status === "done" &&
								!child.imageCount &&
								child.output
							)
								outputs.push({ id, output: child.output });
							if (child.recordedSource) calls.push({ id, name, source: child.recordedSource });
						}
					}
					if (calls.length || outputs.length) {
						const reads = outputs.length ? encodeNestedReads(toolResultOutput(event.message).output, outputs) : [];
						this.finalizePersistedMessage(event.message, { toolCallId, toolName, calls, reads });
					}
					return;
				}
				const message = event.message as { role: string };
				const id = message.role === "assistant" ? this.currentAssistantItemId : this.lastItemIdOfRole(message.role);
				if (!id) return;
				const resolveToolSource = message.role === "assistant" ? this.toolSourceResolver() : undefined;
				let timing: MessageTiming | undefined;
				if (message.role === "assistant") {
					const completedAt = Date.now();
					timing = {
						completedAt,
						...(this.firstAssistantDeltaAt === undefined
							? {}
							: { generationMs: Math.max(0, completedAt - this.firstAssistantDeltaAt) }),
					};
				}
				const item = this.decorateMessage(messageToItem(message, id, false, resolveToolSource, timing), event.message);
				if (item) {
					if (item.kind === "assistant") {
						this.currentRunAssistantError =
							item.stopReason === "error" || item.stopReason === "aborted" || Boolean(item.errorMessage);
					}
					this.emit({ type: "item_replaced", item });
				}
				if (timing || item) this.finalizePersistedMessage(event.message, timing, item?.id);
				if (message.role === "user") this.emitBranches();
				if (message.role === "assistant") {
					this.currentAssistantItemId = undefined;
					this.firstAssistantDeltaAt = undefined;
					this.autoTitle?.syncBranch(this.firstValidUserEntry()?.entryId, Boolean(this.state.name));
					this.emitContextUsage();
				}
				return;
			}
			case "tool_execution_start": {
				const source = toolSourceHint(
					this.session.getAllTools().find((tool) => tool.name === event.toolName)?.sourceInfo?.source,
				);
				// Start precedes tool selection, argument validation and approval. Never publish
				// this hint as the recorded identity until the shared pre-execution hook confirms it.
				const previous = this.state.tools[event.toolCallId];
				if (isPackageSource(source) && (!previous || previous.status === "pending"))
					this.pendingToolSources.set(event.toolCallId, { source, confirmed: false });
				else this.pendingToolSources.delete(event.toolCallId);
				this.startToolView(event.toolCallId, event.toolName, event.args);
				this.emit({
					type: "tool_started",
					toolCallId: event.toolCallId,
					name: event.toolName,
					args: event.args,
					...(event.parentToolCallId
						? {
								parentToolCallId: event.parentToolCallId,
								display: describeToolCall(event.toolName, event.args),
								source,
							}
						: {}),
				});
				return;
			}
			case "tool_execution_update": {
				const candidate = this.pendingToolSources.get(event.toolCallId);
				const row = this.toolViews.get(event.toolCallId);
				if (row) {
					row.result = event.partialResult;
					row.partial = true;
					this.scheduleToolView(event.toolCallId, "result");
				}
				const { output } = toolResultOutput(event.partialResult);
				const reported = vmWaitingNamespaces(event.toolName, event.partialResult);
				// A same-named extension tool must not drive the wait label.
				const waitingNamespaces =
					reported && isVmEntryTool(this.session.getAllTools(), event.toolName) ? reported : undefined;
				const display =
					agentDisplayFromResult(event.toolName, this.state.tools[event.toolCallId]?.args, event.partialResult) ??
					subagentDisplayFromResult(event.partialResult);
				this.emit({
					type: "tool_updated",
					toolCallId: event.toolCallId,
					...(candidate?.confirmed ? { recordedSource: candidate.source } : {}),
					output: waitingNamespaces && !output ? (this.state.tools[event.toolCallId]?.output ?? "") : output,
					...(waitingNamespaces ? { waitingNamespaces } : {}),
					...(display ? { display } : {}),
				});
				return;
			}
			case "tool_execution_end": {
				const candidate = this.pendingToolSources.get(event.toolCallId);
				this.pendingToolSources.delete(event.toolCallId);
				const row = this.toolViews.get(event.toolCallId);
				if (row) {
					row.result = event.result;
					row.partial = false;
					row.isError = event.isError;
					row.durationMs = event.durationMs;
					this.renderToolView(event.toolCallId, "result");
				}
				const { output, imageCount } = toolResultOutput(event.result);
				// Nested (codemode) calls have no transcript entry of their own, so keep their images here.
				const images = this.state.tools[event.toolCallId]?.parentToolCallId
					? extractImages((event.result as { content?: unknown } | undefined)?.content)
					: [];
				if (images.length > 0) {
					this.nestedImages.set(event.toolCallId, images);
					if (this.nestedImages.size > 64) {
						const oldest = this.nestedImages.keys().next().value;
						if (oldest !== undefined) this.nestedImages.delete(oldest);
					}
				}
				const display =
					agentDisplayFromResult(event.toolName, this.state.tools[event.toolCallId]?.args, event.result) ??
					subagentDisplayFromResult(event.result);
				this.emit({
					type: "tool_ended",
					toolCallId: event.toolCallId,
					...(candidate?.confirmed ? { recordedSource: candidate.source } : {}),
					isError: event.isError,
					output,
					imageCount,
					durationMs: event.durationMs,
					diffs: resultDiff(event.result, this.state.tools[event.toolCallId]?.args),
					...(display ? { display } : {}),
				});
				return;
			}
			case "queue_update":
				this.emit({ type: "queue_updated", steering: [...event.steering], followUp: [...event.followUp] });
				return;
			case "compaction_start":
				this.emit({ type: "compaction_started" });
				return;
			case "compaction_end":
				this.execSessions.invalidateBriefing();
				this.emit({ type: "compaction_ended", errorMessage: event.errorMessage });
				if (event.result) {
					if (this.state.planMode?.active) this.planSender?.(planInstructions(this.state.planMode.planPath));
					// pi (still in 1.7.0) appends compaction entries without an entry_appended event; item ids are entry
					// ids, so a later entry_appended for the same entry only replaces this item.
					const entry = this.session.sessionManager.getBranch().findLast((e) => e.type === "compaction");
					if (entry) for (const item of projectHistory([entry]).items) this.emit({ type: "item_added", item });
				}
				if (event.errorMessage && !event.aborted) {
					this.emit({ type: "notification", level: "error", message: event.errorMessage });
				}
				this.autoTitle?.syncBranch(this.firstValidUserEntry()?.entryId, Boolean(this.state.name));
				this.emitContextUsage();
				this.resumePendingChanges();
				return;
			case "entry_appended": {
				const entry = event.entry;
				if (entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "custom") {
					const { items } = this.projectDisplayHistory([entry]);
					for (const item of items) this.emit({ type: "item_added", item });
				}
				return;
			}
			case "auto_retry_start":
				this.emit({
					type: "retry_started",
					attempt: event.attempt,
					maxAttempts: event.maxAttempts,
					errorMessage: event.errorMessage,
				});
				return;
			case "auto_retry_end":
				this.emit({ type: "retry_ended" });
				return;
			case "session_info_changed":
				this.emit({ type: "name_changed", name: event.name });
				return;
			case "thinking_level_changed":
				this.emit({
					type: "thinking_level_changed",
					level: event.level,
					availableLevels: this.session.getAvailableThinkingLevels(),
				});
				return;
			default:
				return;
		}
	}

	private lastItemIdOfRole(role: string): string | undefined {
		const kind = role === "user" ? "user" : role === "assistant" ? "assistant" : "notice";
		for (let i = this.state.items.length - 1; i >= 0; i--) {
			const item = this.state.items[i]!;
			if (item.kind === kind && item.id.startsWith("live-")) return item.id;
		}
		return undefined;
	}
}

/** "npm:@scope/pkg" -> "@scope/pkg", "auto" -> "local". */
function originLabel(source: string): string {
	if (source === "auto") return "local";
	return toolSourceHint(source.replace(/^extension:/, ""))?.replace(/^npm:/, "") ?? "extension";
}

export type { Interaction };
