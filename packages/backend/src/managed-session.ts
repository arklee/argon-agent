/**
 * One loaded pi session. Owns the AgentSessionRuntime, translates pi events to Argon events,
 * keeps the authoritative SessionState (via the shared reducer), numbers events, and keeps a
 * replay buffer so reconnecting clients can catch up without a full snapshot.
 *
 * The agent's lifecycle is independent of clients: runs continue and interactions stay pending
 * while no client is attached.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
	AgentModeInfo,
	AvailableToolInfo,
	EntryTrace,
	ExtensionToolView,
	FileDiff,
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
	type PermissionMode,
	type SessionDiagnostic,
	type SessionEvent,
	type SessionEventEnvelope,
	type SessionRunOutcome,
	type SessionSnapshot,
	type SessionState,
	type SessionTreeSnapshot,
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
import { patchedPaths, patchFileDiffs, planPatch } from "./apply-patch.ts";
import { createAskExtension } from "./ask.ts";
import { generateTitle, titleModel } from "./auto-title.ts";
import { isReadOnlyBrowserCall } from "./browser/index.ts";
import {
	createBuiltinExtensions,
	createPreApprovalExtensions,
	defaultEnabled,
	sessionMcpOptions,
} from "./builtin-extensions.ts";
import { previewDiff, resultDiff } from "./diff-preview.ts";
import { type ExtensionConfigStore, extensionId } from "./extension-config.ts";
import { displayHints, ExtensionRenderer } from "./extension-render.ts";
import { createExtensionUiBridge, type ExtensionUiBridge } from "./extension-ui-bridge.ts";
import { completeFile, type FileCompletion } from "./file-completion.ts";
import { createFileLinkPromptExtension } from "./file-link-prompt.ts";
import { InteractionBroker } from "./interactions.ts";
import { createLogger } from "./log.ts";

const log = createLogger("session");

import { createMcpBridge, type McpBridge, type McpSignInUi } from "./mcp-bridge.ts";
import { activeToolNames } from "./model-family.ts";
import { EDIT_TOOLS, MODEL_FEATURES, reconcileFeatures, toolFeature } from "./model-features.ts";
import { createNestedDiffExtension } from "./nested-diffs.ts";
import { openaiFeaturesEnabled } from "./openai-features.ts";
import { configureSessionPackageManager, type PackageBunHost } from "./package-manager-command.ts";
import {
	createPermissionExtension,
	isUnsandboxedBash,
	READ_ONLY_TOOLS,
	type ToolCallCheck,
	type ToolCallDecision,
} from "./permissions.ts";
import { buildImplementationPrompt, createPlanModeExtension } from "./plan-mode.ts";
import { createPresetExtension, ModeRegistry } from "./preset-extension.ts";
import type { ResolvedProjectTrust } from "./project-trust.ts";
import { RequestError } from "./request-error.ts";
import { createSandboxExtension, sandboxFor } from "./sandbox.ts";
import { effectiveMode, SandboxPolicy } from "./sandbox-policy.ts";
import { projectSessionTree } from "./session-tree.ts";
import { type ArgonSettingsStore, suggestRule } from "./settings.ts";
import { discoverAgents, effectiveSubagentSettings } from "./subagent/agents.ts";
import type { CreateSubagentExtensionDeps } from "./subagent/extension.ts";
import { finalizeSubagentResult } from "./subagent/extension.ts";
import {
	type ChildSessionHandle,
	createSubagentExtension,
	type SpawnChildSessionOptions,
	subagentBoundaryViolation,
} from "./subagent/index.ts";
import { resolveMentionTarget } from "./subagent/mention.ts";
import { runSubagent, type SingleSubagentResult } from "./subagent/runner.ts";
import { describeToolCall, subagentDisplayFromResult } from "./tool-display.ts";
import { type PresetStore, resolveToolPreset, type ToolPreset } from "./tool-presets.ts";
import { createTraceCaptureExtension } from "./trace-capture.ts";
import { extractTraceFromCapture, type RawTraceCapture, SessionTraceStore } from "./trace-store.ts";
import {
	contentToText,
	MESSAGE_TIMING_ENTRY,
	type MessageTiming,
	messageToItem,
	projectHistory,
	type SubagentMentionDetails,
	subagentMentionItems,
	toolResultOutput,
	toUsage,
} from "./translate.ts";
import { theme as displayTheme, type TuiHost } from "./tui-host.ts";
import { createUIBridge } from "./ui-bridge.ts";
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
const TOOL_PRESET_ENTRY = "argon.tool_preset";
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
	packageBunHost?: PackageBunHost;
	agentDir: string;
	/** Directory where per-session sidecar LLM request traces (`<sessionId>.jsonl`) are stored. */
	tracesDir?: string;
	modelRuntime: ModelRuntime;
	/** Default permission mode and persisted "always allow" rules. */
	settings: ArgonSettingsStore;
	/** User-defined and built-in agent presets (decisions D29). */
	presetStore?: PresetStore;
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
	spawnSubagent?(
		options: SpawnChildSessionOptions & {
			parentBroker: InteractionBroker;
			parentAllowedDomains: Set<string>;
			parentToolPreset?: string;
		},
	): Promise<ChildSessionHandle>;
	/** Release a finished subagent child session (unloaded once no client is viewing it). */
	releaseSubagent?(sessionId: string): void;
}

export type SubagentRuntimeOptions = SpawnChildSessionOptions & {
	parentBroker: InteractionBroker;
	parentAllowedDomains: Set<string>;
	parentToolPreset?: string;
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
	private clientCount = 0;
	private undeliveredNotifications: {
		event: Extract<SessionEvent, { type: "notification" }>;
		at: number;
		seq: number;
	}[] = [];
	private shutdownRequested = false;
	private displayRenderer = new ExtensionRenderer();
	private toolViews = new Map<string, ToolViewRow>();
	private noticeViews = new Map<string, string[] | undefined>();
	private disposeWidgets: () => void = () => {};
	private updateEditorText: (text: string) => void = () => {};
	/** When the session was created (its file header), for listing sessions that have no file yet. */
	readonly createdAt: number;
	private tuiHost?: TuiHost;
	private readonly broker: InteractionBroker;
	private readonly promptResults = new Map<string, Promise<PromptDisposition>>();
	private unsandboxedBashAllowed = false;
	private readonly networkAllowedDomains = new Set<string>();
	private readonly sessionAllowedTools = new Set<string>();
	private toolSetPending = false;
	private featureState: Record<string, boolean> = {};
	private readonly editFallbackWarnings = new Set<string>();
	private resolvedEditTools: string[] = [];
	private readonly presetAddedTools = new Set<string>();
	private readonly presetRemovedTools = new Set<string>();
	private readonly modeRegistry: ModeRegistry;
	private readonly presetStore?: PresetStore;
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
	private reloading = false;
	private resourceDiagnostics = new Map<string, SessionDiagnostic>();
	private settingsDiagnostics: ResourceDiagnostic[] = [];
	private diagnosticCounter = 0;
	private hasReloaded = false;
	private readonly trust: { extensions?: LoadExtensionsResult; decision?: ResolvedProjectTrust };
	private readonly subagentConfig?: SubagentRuntimeOptions;
	private readonly readOnly: boolean;
	private subagentDeps?: CreateSubagentExtensionDeps;
	private mentionController?: AbortController;
	private mentionWork?: Promise<void>;
	private readonly mentionQueue: Array<{ text: string; start: () => void }> = [];
	private readonly extensionIds: Map<string, string>;
	private readonly traceStore: SessionTraceStore;
	private pendingTrace: RawTraceCapture | undefined;

	private constructor(
		private readonly runtime: AgentSessionRuntime,
		private readonly mcp: McpBridge,
		private readonly extensionUi: ExtensionUiBridge,
		private readonly agentDir: string,
		permissionMode: PermissionMode,
		private appliedToolPreset: ToolPreset,
		private readonly resolveProjectTrust: ManagedSessionDeps["resolveProjectTrust"],
		projectTrust: ResolvedProjectTrust | undefined,
		private readonly sessionHost?: ExtensionSessionHost,
		private readonly modelRuntime?: ModelRuntime,
		private readonly settings?: ArgonSettingsStore,
		trust: { extensions?: LoadExtensionsResult; decision?: ResolvedProjectTrust } = {},
		options: {
			readOnly?: boolean;
			subagent?: SubagentRuntimeOptions;
			extensionIds?: Map<string, string>;
			modeRegistry?: ModeRegistry;
			presetStore?: PresetStore;
			tracesDir?: string;
		} = {},
	) {
		const session = runtime.session;
		this.trust = trust;
		this.extensionIds = options.extensionIds ?? new Map();
		this.modeRegistry = options.modeRegistry ?? new ModeRegistry();
		this.presetStore = options.presetStore;
		this.traceStore = new SessionTraceStore(
			options.tracesDir ? join(options.tracesDir, `${session.sessionId}.jsonl`) : undefined,
		);
		this.subagentConfig = options.subagent;
		this.readOnly = Boolean(options.readOnly || options.subagent);
		const created = Date.parse(session.sessionManager.getHeader()?.timestamp ?? "");
		this.createdAt = Number.isNaN(created) ? Date.now() : created;
		for (const entry of session.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== SESSION_ALLOW_ENTRY) continue;
			const data = entry.data as { tool?: unknown; unsandboxed?: unknown } | undefined;
			if (data?.tool === "bash" && data.unsandboxed === true) this.unsandboxedBashAllowed = true;
			else if (typeof data?.tool === "string") this.sessionAllowedTools.add(data.tool);
		}
		this.state = createEmptySessionState({
			sessionId: session.sessionId,
			cwd: runtime.cwd,
			sessionPath: session.sessionFile,
		});
		if (this.readOnly) this.state.readOnly = true;
		if (options.subagent) {
			this.state.parentSessionId = options.subagent.parentSessionId;
			this.state.subagent = {
				agent: options.subagent.agent.name,
				task: options.subagent.task,
				...(options.subagent.batchIndex === undefined ? {} : { batchIndex: options.subagent.batchIndex }),
			};
		}
		this.state.toolPreset = appliedToolPreset.id;
		this.state.permissionMode = effectiveMode(permissionMode, settings?.support);
		this.state.projectTrust = projectTrust?.info;
		this.appliedProjectTrust = projectTrust?.trusted;
		this.state.mcp = mcp.status;
		this.broker = new InteractionBroker({
			onUpdated: (interaction) => this.emit({ type: "interaction_updated", interaction }),
			onRequested: (interaction) => this.emit({ type: "interaction_requested", interaction }),
			onResolved: (interactionId) => this.emit({ type: "interaction_resolved", interactionId }),
		});
	}

	/** Create a new session in `cwd`, or open an existing session file. */
	static async load(target: SessionTarget, deps: ManagedSessionDeps): Promise<ManagedSession> {
		const extensionIds = new Map<string, string>();
		const modeRegistry = new ModeRegistry();
		// The permission extension is created before the ManagedSession exists; it calls through this ref.
		let self: ManagedSession | undefined;
		const permissionExtension = createPermissionExtension({
			previewNestedCall: async (check) => {
				await self?.previewNestedCall(check);
			},
			checkToolCall: (check) =>
				self ? self.checkToolCall(check) : Promise.resolve({ allow: false, reason: "Session not ready" }),
		});
		const writeDiffExtension = createWriteDiffExtension({
			takeWriteDiff: (toolCallId) => self?.takeWriteDiff(toolCallId),
		});
		const traceCaptureExtension = createTraceCaptureExtension({
			onContextWithSystem: (messages) => self?.captureContextWithSystem(messages),
			onBeforeProviderRequest: (payload) => self?.captureBeforeProviderRequest(payload),
			onAfterProviderResponse: (status, headers) => self?.captureAfterProviderResponse(status, headers),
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
		const extensionUi = createExtensionUiBridge();
		let projectTrust: ResolvedProjectTrust | undefined;
		const trust: { extensions?: LoadExtensionsResult; decision?: ResolvedProjectTrust } = {};
		const trustErrors: string[] = [];
		const onTrustError = (message: string) => {
			log.warn(message);
			if (self) self.appendDiagnostic({ level: "error", source: "extension", message });
			else trustErrors.push(message);
		};

		let subagentDeps: CreateSubagentExtensionDeps | undefined;
		const subagentConfig = target.kind === "subagent" ? target.config : undefined;
		const isReadOnlyTarget = Boolean(subagentConfig || (target.kind === "open" && target.readOnly));

		const createRuntime: CreateAgentSessionRuntimeFactory = async ({
			cwd,
			agentDir,
			sessionManager,
			sessionStartEvent,
		}) => {
			const settingsManager = SettingsManager.create(cwd, agentDir, {
				projectTrusted: subagentConfig ? subagentConfig.projectTrusted : false,
			});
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

			const subagentExtensionFilter = subagentConfig
				? (resource: { path: string; enabled: boolean }) => {
						const lower = resource.path.toLowerCase();
						if (lower === "builtin:ask" || lower === "builtin:todo" || lower === "builtin:plan-mode") {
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

			const builtinFactories = subagentConfig
				? createBuiltinExtensions(
						deps.settings,
						() => (self?.appliedToolPreset ?? initialPreset).codemodeMode,
						sessionMcpOptions(agentDir, sessionManager, deps.settings),
						(id) => self?.featureState[id] ?? false,
					).filter((ext) => {
						if (ext.name === "todo") return false;
						if (ext.name === "mcp") return subagentConfig.enableMcp;
						return true;
					})
				: createBuiltinExtensions(
						deps.settings,
						() => (self?.appliedToolPreset ?? initialPreset).codemodeMode,
						sessionMcpOptions(agentDir, sessionManager, deps.settings),
						(id) => self?.featureState[id] ?? false,
					);

			subagentDeps = deps.sessionHost?.spawnSubagent
				? {
						agentDir,
						argonHome: deps.settings.argonHome,
						modelRuntime: deps.modelRuntime,
						getSubagentSettings: () => deps.settings.get().subagents ?? {},
						getParentPermissionMode: () => self?.state.permissionMode ?? deps.settings.permissionModeFor(cwd),
						getParentSessionId: () => self?.state.sessionId ?? "",
						spawnChildSession: (opts) => {
							if (!self || !deps.sessionHost?.spawnSubagent) throw new Error("Subagent host unavailable");
							return deps.sessionHost.spawnSubagent({
								...opts,
								parentBroker: subagentConfig?.parentBroker ?? self.broker,
								parentAllowedDomains: subagentConfig?.parentAllowedDomains ?? self.networkAllowedDomains,
								parentToolPreset: subagentConfig?.parentToolPreset ?? self.appliedToolPreset.id,
							});
						},
						releaseChildSession: (childId) => deps.sessionHost?.releaseSubagent?.(childId),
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
			const parentSubagentExtension = subagentDeps ? createSubagentExtension(subagentDeps) : undefined;

			const services = await createAgentSessionServices({
				cwd,
				agentDir,
				modelRuntime: deps.modelRuntime,
				settingsManager,
				resourceLoaderReloadOptions: {
					resolveProjectTrust: resolveReloadTrust,
				},
				// The permission gate goes first so its tool_call handler runs before any other extension's.
				resourceLoaderOptions: {
					...(subagentConfig && subagentConfig.enableExtensions === false ? { noExtensions: true } : {}),
					...(subagentConfig && subagentConfig.enableSkills === false ? { noSkills: true } : {}),
					...(subagentConfig && Array.isArray(subagentConfig.enableSkills)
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
					...(subagentConfig
						? {
								noPromptTemplates: true,
								appendSystemPromptOverride: (base) => [...subagentConfig.systemPromptAppendices, ...base],
							}
						: {}),
					extensionFilter: (resource) => {
						extensionIds.set(resource.path, extensionId(resource));
						return subagentExtensionFilter?.(resource) ?? defaultEnabled(extensionId(resource), resource.enabled);
					},
					extensionFactories: [
						extensionUi.extension,
						// Guards that block or normalize arguments run before the gate so approval reflects what executes.
						...createPreApprovalExtensions(),
						permissionExtension,
						createPresetExtension({
							isEnabled: () => !subagentConfig && deps.settings.get().presetsEnabled !== false,
							getPreset: () => self?.appliedToolPreset ?? initialPreset,
							modes: modeRegistry,
						}),
						...(!subagentConfig
							? [
									createFileLinkPromptExtension(),
									createAskExtension(() => {
										if (!self) throw new Error("Session not ready");
										return self.broker;
									}),
									createPlanModeExtension(() => {
										if (!self) throw new Error("Session not ready");
										const current = self;
										return {
											async promptCurrent(text: string) {
												await current.prompt({
													clientMessageId: randomUUID(),
													text,
													streamingBehavior: "followUp",
												});
											},
											async startFreshWithPlan(plan, note) {
												const host = current.requireHost();
												const target = await host.createSession(current.state.cwd, {
													parentSession: current.sessionPath,
												});
												const snap = current.state;
												if (snap.model) {
													await target.setModel(snap.model, deps.modelRuntime).catch(() => {});
												}
												if (snap.thinkingLevel) {
													target.setThinkingLevel(snap.thinkingLevel);
												}
												target.setPermissionMode(snap.permissionMode);
												target.setToolPreset(current.appliedToolPreset);
												host.announce(current, target);
												await target.prompt({
													clientMessageId: randomUUID(),
													text: buildImplementationPrompt(plan, note),
												});
												return { sessionId: target.snapshot().state.sessionId };
											},
										};
									}),
								]
							: []),
						...(parentSubagentExtension ? [parentSubagentExtension] : []),
						createSandboxExtension({
							cwd,
							settings: deps.settings,
							shellPath: settingsManager.getShellPath(),
							commandPrefix: settingsManager.getShellCommandPrefix(),
							mode: () => self?.state.permissionMode ?? deps.settings.permissionModeFor(cwd),
							session: () => {
								if (!self) throw new Error("Session not ready");
								return {
									id: self.state.sessionId,
									cwd: self.state.cwd,
									broker: subagentConfig ? subagentConfig.parentBroker : self.broker,
									allowedDomains: subagentConfig ? subagentConfig.parentAllowedDomains : self.networkAllowedDomains,
									extraWritableRoots: subagentConfig?.extraWritableRoots,
								};
							},
						}),
						writeDiffExtension,
						nestedDiffExtension,
						traceCaptureExtension,
						...builtinFactories,
						...(!subagentConfig || subagentConfig.enableMcp ? [mcp.extension] : []),
					],
				},
			});
			// AgentSession.reload() otherwise calls loader.reload() without the startup trust callback.
			// Preserve that public SDK option on EVERY reload: newly enabled user extensions must get
			// their project_trust vote before any project extension is imported, not afterwards.
			const reloadResources = services.resourceLoader.reload.bind(services.resourceLoader);
			services.resourceLoader.reload = (options) =>
				reloadResources({ ...options, resolveProjectTrust: resolveReloadTrust });
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					...(subagentConfig?.model ? { model: subagentConfig.model } : {}),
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
		if (target.kind === "new" && target.setup) await target.setup(sessionManager);
		const entry = sessionManager
			.getEntries()
			.findLast((e) => e.type === "custom" && e.customType === TOOL_PRESET_ENTRY);
		let initialPreset = resolveToolPreset(
			subagentConfig?.parentToolPreset ??
				(entry?.type === "custom" ? (entry.data as { preset?: unknown } | null)?.preset : undefined),
			deps.settings.toolPresetFor(sessionManager.getCwd()),
			deps.presetStore,
			modeRegistry.list(),
		);
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: sessionManager.getCwd(),
			agentDir: deps.agentDir,
			sessionManager,
		});
		// For a brand-new session with no explicit project override, check preset `match` rules against the initial model.
		if (
			target.kind === "new" &&
			!subagentConfig &&
			!entry &&
			deps.settings.get().presetsEnabled !== false &&
			!deps.settings.getProject(sessionManager.getCwd()).toolPreset &&
			deps.presetStore
		) {
			const matched = deps.presetStore.matchForModel(
				runtime.session.model?.provider,
				runtime.session.model?.id,
				modeRegistry.list(),
			);
			if (matched) initialPreset = matched;
		}
		const managed = new ManagedSession(
			runtime,
			mcp,
			extensionUi,
			deps.agentDir,
			subagentConfig
				? subagentConfig.permissionMode
				: (ManagedSession.storedPermissionMode(sessionManager) ??
						deps.settings.permissionModeFor(sessionManager.getCwd())),
			initialPreset,
			deps.resolveProjectTrust,
			projectTrust,
			deps.sessionHost,
			deps.modelRuntime,
			deps.settings,
			trust,
			{
				readOnly: isReadOnlyTarget,
				subagent: subagentConfig,
				extensionIds,
				modeRegistry,
				presetStore: deps.presetStore,
				tracesDir: deps.tracesDir,
			},
		);
		self = managed;
		managed.subagentDeps = subagentDeps;
		for (const message of trustErrors) managed.appendDiagnostic({ level: "error", source: "extension", message });
		await managed.bind();
		managed.applyToolSet(initialPreset);
		// With the preset system off Argon stays out of the way, so it does not activate modes either.
		if (!subagentConfig && deps.settings.get().presetsEnabled !== false) {
			const mode = modeRegistry.get(initialPreset.mode ?? "classic");
			const ctx = managed.session.extensionRunner?.createCommandContext?.();
			if (mode?.activate && ctx) {
				try {
					await mode.activate(ctx);
				} catch (error) {
					log.warn(`mode "${mode.id}" activate failed: ${error}`);
				}
			}
		}
		if (subagentConfig) {
			if (subagentConfig.agent.tools) {
				const allowed = new Set(subagentConfig.agent.tools);
				const reconciled = new Set(managed.session.getActiveToolNames());
				if (EDIT_TOOLS.some((name) => allowed.has(name))) {
					for (const name of EDIT_TOOLS) allowed.delete(name);
					for (const name of managed.resolvedEditTools) allowed.add(name);
				}
				// Preserve codemode when the session uses codemode / codemode_only so pi's
				// prepareCodemodeLoadout exposes only the allowlisted tools to scripts.
				if (initialPreset.codemodeMode !== undefined) allowed.add("codemode");
				managed.session.setActiveToolsByName(
					managed.session
						.getAllTools()
						.map((tool) => tool.name)
						.filter((name) => {
							const controlled = toolFeature(name) || name === "bash" || name === "powershell";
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

	get lastRunOutcome(): SessionRunOutcome | undefined {
		return this.state.lastRunOutcome;
	}

	get isReadOnly(): boolean {
		return this.readOnly;
	}

	get hasClients(): boolean {
		return this.clientCount > 0;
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
			runPrompt: (text: string, options: { maxTurns: number; onTokens?: (tokens: number) => void }) =>
				this.runSubagentPrompt(text, options),
			abort: () => this.abort(),
		};
	}

	private async runSubagentPrompt(
		text: string,
		options: { maxTurns: number; onTokens?: (tokens: number) => void },
	): Promise<{
		content: string;
		stopReason?: string;
		errorMessage?: string;
		tokens: number;
		branch: SessionEntry[];
	}> {
		let turns = 0;
		let wrapUpSent = false;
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
			if (event.type === "turn_end") {
				turns++;
				if (options.maxTurns > 1 && turns === options.maxTurns - 1 && !wrapUpSent) {
					wrapUpSent = true;
					void this.session
						.steer("You have reached your turn limit. Wrap up immediately and provide your final report now.")
						.catch(() => undefined);
				} else if (turns >= options.maxTurns) {
					void this.abort().catch(() => undefined);
				}
			}
			if (event.type === "agent_settled") {
				settled = true;
				resolveSettled();
			}
		});

		try {
			await this.session.prompt(text, { expandPromptTemplates: false });
			if (!settled) await settledPromise;
		} finally {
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
			branch: this.session.sessionManager.getBranch(),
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
		const unsubscribe = this.subscribe(listener);
		this.clientCount++;
		let done = false;
		return () => {
			if (done) return;
			done = true;
			this.clientCount--;
			unsubscribe();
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
			}
		});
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
		if (this.state.toolPresetPending && this.isIdleForChanges()) {
			const preset = resolveToolPreset(
				this.state.toolPreset,
				this.settings?.toolPresetFor(this.state.cwd),
				this.presetStore,
				this.modeRegistry.list(),
			);
			this.applyToolSet(preset);
			this.emit({ type: "tool_preset_changed", preset: preset.id, pending: false });
		}
		if (this.toolSetPending && this.isIdleForChanges()) this.applyToolSet();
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

		if (this.mentionController) {
			this.mentionQueue.push({
				text: params.text,
				start: () => {
					this.promptResults.delete(params.clientMessageId);
					void this.prompt(params).catch((error: unknown) =>
						this.emit({ type: "notification", level: "error", message: String(error) }),
					);
				},
			});
			this.emit({ type: "queue_updated", steering: [], followUp: this.mentionQueue.map((p) => p.text) });
			const queued = Promise.resolve("queued" as const);
			this.cachePromptResult(params.clientMessageId, queued);
			return queued;
		}

		return this.startPromptRun(params.clientMessageId, (preflightResult) =>
			this.session.prompt(params.text, {
				source: "rpc",
				images: params.images?.map((image) => ({
					type: "image" as const,
					data: image.data,
					mimeType: image.mimeType,
				})),
				streamingBehavior: this.session.isStreaming ? (params.streamingBehavior ?? "followUp") : undefined,
				preflightResult,
			}),
		);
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
					const finishPreflight = () => {
						if (answered) return;
						answered = true;
						this.promptPreflights--;
						this.resumePendingChanges();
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

	/** Execute directly, without starting a parent model turn or saving project defaults. */
	mentionSubagent(params: { clientMessageId: string; target: string; text: string }): Promise<PromptDisposition> {
		const existing = this.promptResults.get(params.clientMessageId);
		if (existing) return existing;
		if (!params.clientMessageId || !params.target?.trim() || !params.text?.trim())
			return Promise.reject(new RequestError("bad_request", "clientMessageId, target and text are required"));
		if (
			this.isRunning ||
			this.session.isStreaming ||
			this.mentionController ||
			this.promptPreflights ||
			this.state.compacting
		)
			return Promise.reject(new RequestError("conflict", "Parent session is busy"));
		const deps = this.subagentDeps;
		if (!deps) return Promise.reject(new RequestError("bad_request", "Subagent host unavailable"));
		const controller = new AbortController();
		this.mentionController = controller;
		const result = (async (): Promise<PromptDisposition> => {
			await this.applyPendingProjectTrust();
			const projectTrusted = this.appliedProjectTrust === true;
			const settings = effectiveSubagentSettings(deps.getSubagentSettings());
			const agents = await discoverAgents(this.state.cwd, {
				agentDir: deps.agentDir,
				projectTrusted,
				customize: settings.customize,
			});
			const branch = this.session.sessionManager.getBranch();
			const target = resolveMentionTarget(branch, agents, params.target, settings.disabled);
			const id = randomUUID();
			const mention = {
				id,
				target: params.target,
				text: params.text,
				timestamp: Date.now(),
				...(target.resume ? { resume: target.resume } : {}),
			};
			const initial: SingleSubagentResult = {
				agent: target.agent.name,
				agentDisplayName: target.agent.displayName,
				agentColor: target.agent.color,
				runName: target.name,
				task: params.text,
				status: "running",
				tokens: 0,
				durationMs: 0,
			};
			const details: SubagentMentionDetails = { mode: "single", results: [initial], mention };
			this.emit({ type: "run_started" });
			for (const item of subagentMentionItems(details)) this.emit({ type: "item_added", item });
			this.emit({
				type: "tool_started",
				toolCallId: id,
				name: "subagent",
				args: { agent: target.agent.name, task: params.text, ...(target.resume ? { resume: target.resume } : {}) },
			});
			this.emit({ type: "tool_updated", toolCallId: id, output: "", display: subagentDisplayFromResult({ details }) });
			this.mentionWork = (async () => {
				let outcome = initial;
				try {
					if (
						target.agent.source === "project" &&
						!(await deps.confirmProjectAgents([target.agent.name], controller.signal))
					)
						throw new Error("Project subagent definition was not approved");
					outcome = await runSubagent(deps, {
						parentSessionId: this.sessionId,
						parentBranch: branch,
						agent: target.agent,
						task: params.text,
						cwd: this.state.cwd,
						projectTrusted,
						parentModel: this.session.model,
						resume: target.resume,
						name: target.name,
						signal: controller.signal,
						onProgress: (progress) => {
							this.emit({
								type: "tool_updated",
								toolCallId: id,
								output: progress.content ?? "",
								display: subagentDisplayFromResult({ details: { mode: "single", results: [progress] } }),
							});
						},
					});
				} catch (error) {
					outcome = {
						...initial,
						status: controller.signal.aborted ? "aborted" : "failed",
						error: error instanceof Error ? error.message : String(error),
					};
				}
				try {
					const final = finalizeSubagentResult("single", [outcome]);
					const finalDetails: SubagentMentionDetails = { ...final.details!, mention };
					const { output } = toolResultOutput(final);
					for (const item of subagentMentionItems(finalDetails))
						if (item.kind === "assistant") this.emit({ type: "item_replaced", item });
					await this.session.sendCustomMessage(
						{
							customType: "argon.subagent_mention",
							content: `User ran @${params.target} with: ${params.text}\n\n${output}`,
							display: true,
							details: finalDetails,
						},
						{ triggerTurn: false },
					);
					this.emit({
						type: "tool_ended",
						toolCallId: id,
						isError: outcome.status !== "done",
						output: `User ran @${params.target} with: ${params.text}\n\n${output}`,
						imageCount: 0,
						display: subagentDisplayFromResult({ details: finalDetails }),
					});
				} catch (error) {
					this.emit({ type: "tool_ended", toolCallId: id, isError: true, output: String(error), imageCount: 0 });
				} finally {
					this.mentionController = undefined;
					this.mentionWork = undefined;
					this.emit({
						type: "run_settled",
						aborted: controller.signal.aborted,
						outcome: outcome.status === "done" ? "completed" : "error",
					});
					const queued = this.mentionQueue.splice(0);
					this.emit({ type: "queue_updated", steering: [], followUp: [] });
					for (const prompt of queued) prompt.start();
					this.resumePendingChanges();
				}
			})();
			return "started";
		})();
		this.cachePromptResult(params.clientMessageId, result);
		void result.catch(() => {
			this.mentionController = undefined;
			this.promptResults.delete(params.clientMessageId);
			const queued = this.mentionQueue.splice(0);
			if (queued.length) this.emit({ type: "queue_updated", steering: [], followUp: [] });
			for (const prompt of queued) prompt.start();
		});
		return result;
	}

	async steerSubagent(text: string, clientMessageId: string): Promise<PromptDisposition> {
		const existing = this.promptResults.get(clientMessageId);
		if (existing) return existing;
		if (!this.subagentConfig || !this.session.isStreaming)
			throw new RequestError("bad_request", "Only a running subagent can be steered");
		const result = this.session.steer(text).then(() => "queued" as const);
		this.cachePromptResult(clientMessageId, result);
		void result.catch(() => this.promptResults.delete(clientMessageId));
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

	getTree(): SessionTreeSnapshot {
		return projectSessionTree(
			this.session.sessionManager.getTree(),
			this.session.sessionManager.getLeafId(),
			this.sessionId,
			this.traceStore.tracedIds(),
		);
	}

	getEntryTrace(entryId: string): EntryTrace | null {
		return this.traceStore.get(entryId);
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

	/** After the session's history changed underneath (tree navigation): send everyone a fresh state. */
	private rebuildState(): void {
		this.resetFromSession();
		this.emit({ type: "reset", state: this.state });
	}

	private titleInFlight = false;
	private titleAttempts = 0;

	/** Retry unnamed sessions on subsequent completed turns, at most three times per load. */
	private async maybeNameSession(): Promise<void> {
		if (this.titleInFlight || this.titleAttempts >= 3 || this.state.name || this.disposed || !this.modelRuntime) return;
		const firstUser = this.state.items.find((item) => item.kind === "user");
		const firstReply = this.state.items.find((item) => item.kind === "assistant" && !item.errorMessage);
		if (firstUser?.kind !== "user" || firstReply?.kind !== "assistant" || !firstUser.text.trim()) return;
		const model = titleModel(this.modelRuntime, this.session.model);
		if (!model) return;
		this.titleInFlight = true;
		this.titleAttempts++;
		try {
			const replyText = firstReply.blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
			const title = await generateTitle(
				this.modelRuntime,
				model,
				firstUser.text,
				replyText,
				AbortSignal.timeout(30_000),
			);
			// The user may have named it meanwhile.
			if (title && !this.state.name && !this.disposed) this.session.setSessionName(title);
			if (!title) log.warn(`auto title attempt ${this.titleAttempts}/3 returned no usable title`);
		} catch (error) {
			log.warn(
				`auto title attempt ${this.titleAttempts}/3 failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		} finally {
			this.titleInFlight = false;
		}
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
		const mentions = this.mentionQueue.splice(0).map((prompt) => prompt.text);
		if (mentions.length) this.emit({ type: "queue_updated", steering: [...steering], followUp: [] });
		return { steering: [...steering], followUp: [...followUp, ...mentions] };
	}

	async abort(): Promise<void> {
		this.mentionController?.abort();
		this.broker.cancelAll();
		if (this.mentionWork) {
			await this.mentionWork;
			return;
		}
		await this.session.abort();
	}

	async setModel(ref: ModelRef, modelRuntime: ModelRuntime, pool?: string): Promise<void> {
		const model = modelRuntime.getModel(ref.provider, ref.id);
		if (!model) throw new Error(`Model not found: ${ref.provider}/${ref.id}`);
		await this.session.setModel(model);
		this.refreshToolSet();
		this.emit({ type: "model_changed", model: { provider: ref.provider, id: ref.id }, pool });
		this.emitThinkingState();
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

	private applyToolSet(preset = this.appliedToolPreset): void {
		const previousMode = this.modeRegistry.get(this.appliedToolPreset.mode ?? "classic");
		const nextMode = this.modeRegistry.get(preset.mode ?? "classic");
		const settings = this.settings?.get();
		const enabled = settings?.presetsEnabled !== false;

		this.appliedToolPreset = preset;
		this.toolSetPending = false;

		if (previousMode && nextMode && previousMode.id !== nextMode.id && (previousMode.deactivate || nextMode.activate)) {
			const ctx = this.session.extensionRunner?.createCommandContext?.();
			if (ctx) {
				if (previousMode.deactivate) {
					void Promise.resolve(previousMode.deactivate(ctx)).catch((error: unknown) => {
						log.warn(`mode "${previousMode.id}" deactivate failed: ${error}`);
					});
				}
				if (nextMode.activate) {
					void Promise.resolve(nextMode.activate(ctx)).catch((error: unknown) => {
						log.warn(`mode "${nextMode.id}" activate failed: ${error}`);
					});
				}
			}
		}

		const active = this.session.getActiveToolNames();
		const registered = this.session.getAllTools().map(({ name }) => name);
		const owned = nextMode?.ownsTools ?? false;
		const openai = openaiFeaturesEnabled(settings?.openaiFeatures ?? "openai", this.session.model?.provider);
		const availability = this.settings
			? webSearchAvailability(
					this.settings,
					this.session.model,
					this.session.extensionRunner?.createCommandContext?.()?.modelRegistry,
				)
			: { search: false, urlContext: false };
		const features = reconcileFeatures({
			openai,
			search: availability.search,
			dedicatedSearch: settings?.webSearch?.mode === "model" || settings?.webSearch?.mode === "service",
			enabled,
			owned,
			overrides: preset.features,
			registered,
			compactRegistered: this.state.loadedExtensions?.includes("builtin:codex-compact") ?? false,
		});
		this.featureState = features.state;
		const managed = enabled && !owned;
		const include = preset.tools?.include ?? [];
		const exclude = preset.tools?.exclude ?? [];
		const editTool = preset.editTool && preset.editTool !== "auto" ? preset.editTool : openai ? "apply_patch" : "edit";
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

		if (managed && preset.shellTool !== undefined && !["bash", "none"].includes(preset.shellTool))
			log.warn(`Unknown shell tool "${preset.shellTool}"; using bash`);

		const baselineActive = new Set(active);
		for (const name of this.presetRemovedTools) if (registered.includes(name)) baselineActive.add(name);
		for (const name of this.presetAddedTools) baselineActive.delete(name);

		const next = managed
			? activeToolNames(active, {
					codemode: preset.codemodeMode !== undefined,
					editTool,
					shellTool: preset.shellTool,
					registered,
					requiredTools: nextMode?.requiredTools,
					include,
					exclude,
					previousAdded: [...this.presetAddedTools],
					previousRemoved: [...this.presetRemovedTools],
				})
			: [...active];
		this.resolvedEditTools = next.filter((name) => EDIT_TOOLS.some((tool) => tool === name));
		const nextSet = new Set(next);
		for (const feature of MODEL_FEATURES)
			for (const name of feature.tools) {
				if (
					this.featureState[feature.id] &&
					registered.includes(name) &&
					(name !== "url_context" || availability.urlContext)
				)
					nextSet.add(name);
				else nextSet.delete(name);
			}
		next.splice(0, next.length, ...nextSet);
		if (managed) {
			this.presetAddedTools.clear();
			this.presetRemovedTools.clear();
			for (const name of include)
				if (registered.includes(name) && !baselineActive.has(name)) this.presetAddedTools.add(name);
			for (const name of exclude) if (baselineActive.has(name)) this.presetRemovedTools.add(name);
			if (preset.shellTool === "none")
				for (const name of ["bash", "powershell"]) if (baselineActive.has(name)) this.presetRemovedTools.add(name);
		}
		if (next.length !== active.length || next.some((name, index) => name !== active[index]))
			this.session.setActiveToolsByName(next);
	}

	refreshToolSet(): void {
		this.toolSetPending = true;
		if (this.isIdleForChanges()) this.applyToolSet();
	}

	reloadPresetDefinition(): void {
		const next = resolveToolPreset(
			this.state.toolPreset,
			this.settings?.toolPresetFor(this.state.cwd),
			this.presetStore,
			this.modeRegistry.list(),
		);
		const idChanged = next.id !== this.state.toolPreset;
		if (idChanged) {
			const pending = !this.isIdleForChanges();
			if (!pending) this.applyToolSet(next);
			this.emit({ type: "tool_preset_changed", preset: next.id, pending });
		} else {
			this.appliedToolPreset = next;
			this.refreshToolSet();
		}
	}

	getAvailableTools(): AvailableToolInfo[] {
		return this.session.getAllTools().map((tool) => {
			const namespace = tool.namespace?.name;
			const rawSource = tool.sourceInfo?.source ?? "extension";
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
			openai: openaiFeaturesEnabled(settings?.openaiFeatures ?? "openai", this.session.model?.provider),
			search: availability.search,
			dedicatedSearch: settings?.webSearch?.mode === "model" || settings?.webSearch?.mode === "service",
			enabled: settings?.presetsEnabled !== false,
			owned: this.modeRegistry.get(this.appliedToolPreset.mode ?? "classic")?.ownsTools ?? false,
			overrides: this.appliedToolPreset.features,
			registered: this.session.getAllTools().map((tool) => tool.name),
			compactRegistered: true,
		});
		return MODEL_FEATURES.map((feature) => ({ ...feature, inScope: scope[feature.id] }));
	}

	getRegisteredModes(): AgentModeInfo[] {
		return this.modeRegistry.list();
	}

	setToolPreset(preset: ToolPreset): void {
		if (this.state.toolPreset === preset.id) return;
		this.session.sessionManager.appendCustomEntry(TOOL_PRESET_ENTRY, { preset: preset.id });
		const pending = !this.isIdleForChanges();
		if (!pending) this.applyToolSet(preset);
		this.emit({ type: "tool_preset_changed", preset: preset.id, pending });
	}

	setPermissionMode(mode: PermissionMode): void {
		if (mode !== effectiveMode(mode, this.settings?.support))
			throw new Error("The sandbox is not available on this platform");
		this.emit({ type: "permission_mode_changed", mode });
		// Stored in the session file, so reopening the session restores it.
		this.session.sessionManager.appendCustomEntry(PERMISSION_ENTRY, { mode });
	}

	/** The permission mode last chosen in this session, if any (see setPermissionMode). */
	static storedPermissionMode(sessionManager: SessionManager): PermissionMode | undefined {
		const entries = sessionManager.getEntries();
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i] as { type?: string; customType?: string; data?: { mode?: unknown } };
			if (entry.type === "custom" && entry.customType === PERMISSION_ENTRY) {
				return entry.data?.mode === "auto" ? "auto" : entry.data?.mode === "ask" ? "ask" : undefined;
			}
		}
		return undefined;
	}

	rename(name: string): void {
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
		return this.tuiHost?.action(id, revision, action) ?? { ok: false, reason: "gone" };
	}

	respond(interactionId: string, response: InteractionResponse): boolean {
		return this.broker.respond(interactionId, response);
	}

	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		this.mentionQueue.splice(0);
		this.mentionController?.abort();
		await this.mentionWork;
		this.clearDisplayCache();
		if (this.settings) sandboxFor(this.settings).attribution.forget(this.state.sessionId);
		this.broker.cancelAll();
		this.disposeWidgets();
		this.unsubscribe?.();
		await this.trustRefresh?.catch(() => undefined);
		// AgentSessionRuntime.dispose() emits session_shutdown (needed by MCP to close child processes).
		await this.runtime.dispose();
		await this.traceStore.flush();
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
		const ui = createUIBridge(this.broker, (event) => this.emit(event));
		this.disposeWidgets = ui.disposeWidgets;
		this.updateEditorText = ui.setReportedEditorText;
		this.tuiHost = ui.tuiHost;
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
	}

	private reportLoadedExtensions(): void {
		const ids = [
			...new Set(
				this.session.resourceLoader.getExtensions().extensions.flatMap(({ path }) => {
					const id = this.extensionIds.get(path) ?? (path.startsWith("builtin:") ? path : undefined);
					return id ? [id] : [];
				}),
			),
		].sort();
		if (JSON.stringify(ids) !== JSON.stringify(this.state.loadedExtensions))
			this.emit({ type: "extensions_loaded", ids });
	}

	private async reload(): Promise<void> {
		if (this.reloading) throw new Error("Session is already reloading");
		this.reloading = true;
		try {
			this.disposeWidgets();
			// Extensions re-register and republish after reload.
			this.extensionUi.clear();
			for (const namespace of Object.keys(this.state.extensionStates ?? {}))
				this.emit({ type: "extension_state_changed", namespace });
			for (const { key } of this.state.widgets) this.emit({ type: "widget_changed", key });
			this.clearDisplayCache();
			await this.session.reload();
			this.clearDisplayCache();
			const previousState = this.state;
			const previousDisplay = JSON.stringify([this.state.items, this.state.tools]);
			this.resetFromSession();
			if (previousDisplay !== JSON.stringify([this.state.items, this.state.tools]))
				this.emit({ type: "reset", state: this.state });
			else this.state = previousState;
			this.reportLoadedExtensions();
			if (!this.trustRefresh && this.trust.decision) {
				this.appliedProjectTrust = this.trust.decision.trusted;
				this.emit({ type: "project_trust_changed", trust: this.trust.decision.info });
			}
			this.applyToolSet(this.appliedToolPreset);
			this.hasReloaded = true;
			this.reportDiagnostics(true);
		} finally {
			this.reloading = false;
			this.resumePendingChanges();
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

	/** Rebuild the full state from the session tree (on load). */
	private resetFromSession(): void {
		const session = this.session;
		for (const row of this.toolViews.values()) {
			for (const timer of Object.values(row.timers)) clearTimeout(timer);
			row.timers = {};
		}
		const entries = session.sessionManager.getBranch();
		const history = this.projectDisplayHistory(entries);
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
			pendingInteractions: this.broker.list(),
		};
		let state = next;
		for (const item of history.items) state = applySessionEvent(state, { type: "item_added", item });
		for (const result of history.toolResults) {
			state = applySessionEvent(state, { type: "tool_ended", ...result });
		}
		for (const [toolCallId, reason] of history.blockedTools) {
			if (state.tools[toolCallId]) state = applySessionEvent(state, { type: "tool_blocked", toolCallId, reason });
		}
		for (const event of history.nestedToolEvents) state = applySessionEvent(state, event);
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

	private async previewNestedCall(check: ToolCallCheck) {
		const diff = await this.previewToolCall(check);
		if (check.toolName === "write" && diff) this.rememberWriteDiff(check.toolCallId, diff);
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

	private async decideToolCall(
		check: ToolCallCheck,
		diff: FileDiff[] | undefined,
	): Promise<{ allow: true; waited: boolean } | { allow: false; reason: string }> {
		if (this.subagentConfig) {
			const violation = subagentBoundaryViolation(this.subagentConfig.policy, check.toolName, check.input);
			if (violation) {
				return {
					allow: false,
					reason: `Subagent boundary violation (${violation}). Do not rephrase and retry; report the blocker.`,
				};
			}
		}
		if (this.state.permissionMode === "auto") return { allow: true, waited: false };
		// Only the built-in implementations are exempt; a replacement is not trusted by name.
		const builtinAutoAllowExtension: Record<string, string> = {
			ask: "builtin:ask",
			subagent: "builtin:subagent",
			update_plan: "builtin:todo",
			propose_plan: "builtin:plan-mode",
		};
		const expectedBuiltinPath = builtinAutoAllowExtension[check.toolName];
		if (
			expectedBuiltinPath &&
			this.session
				.getAllTools()
				.some(
					(tool) =>
						tool.name === check.toolName &&
						tool.sourceInfo.source === "builtin" &&
						tool.sourceInfo.path === expectedBuiltinPath,
				)
		)
			return { allow: true, waited: false };
		const unsandboxed = isUnsandboxedBash(check);
		const policy = new SandboxPolicy(
			this.state.cwd,
			this.settings?.argonHome ?? this.agentDir,
			undefined,
			undefined,
			this.subagentConfig?.extraWritableRoots,
		);
		const path = (check.input as { path?: unknown } | undefined)?.path;
		const safePath = typeof path === "string" ? path : ".";
		const patchPaths =
			check.toolName === "apply_patch" ? patchedPaths((check.input as { input?: string })?.input ?? "") : undefined;
		const safeBuiltin =
			check.toolName === "apply_patch"
				? Boolean(
						patchPaths?.length &&
							patchPaths.every(
								(file) => policy.canWrite(file.path) && (!file.movePath || policy.canWrite(file.movePath)),
							),
					)
				: check.toolName === "bash"
					? !unsandboxed
					: READ_ONLY_TOOLS.has(check.toolName)
						? policy.canRead(safePath, check.toolName === "grep" || check.toolName === "find")
						: isReadOnlyBrowserCall(check.toolName, check.input)
							? true
							: (check.toolName === "write" || check.toolName === "edit" || check.toolName === "codex_imagegen") &&
								typeof path === "string" &&
								policy.canWrite(path);
		if (safeBuiltin || (unsandboxed ? this.unsandboxedBashAllowed : this.sessionAllowedTools.has(check.toolName))) {
			return { allow: true, waited: false };
		}
		if (!unsandboxed && this.settings?.allows(check.toolName, check.input, this.state.cwd))
			return { allow: true, waited: false };
		const suggestedRule = unsandboxed ? undefined : suggestRule(check.toolName, check.input);
		const approvalBroker = this.subagentConfig ? this.subagentConfig.parentBroker : this.broker;
		const subagentTag = this.subagentConfig
			? `[${this.subagentConfig.agent.name}${this.subagentConfig.batchIndex ? ` #${this.subagentConfig.batchIndex}` : ""}] `
			: "";
		const response = await approvalBroker.request(
			{
				kind: "tool_approval",
				toolCallId: check.toolCallId,
				toolName: `${subagentTag}${check.toolName}`,
				args: check.input,
				diffs: diff,
				suggestedRule,
				unsandboxed: unsandboxed || undefined,
			},
			{ signal: check.signal, fallback: { decision: "deny", reason: "Cancelled" } },
		);
		const decision = "decision" in response ? response.decision : "deny";
		if (decision === "allow_session") {
			if (unsandboxed) this.unsandboxedBashAllowed = true;
			else this.sessionAllowedTools.add(check.toolName);
			this.session.sessionManager.appendCustomEntry(SESSION_ALLOW_ENTRY, {
				tool: check.toolName,
				...(unsandboxed ? { unsandboxed: true } : {}),
			});
		}
		if (decision === "allow_always" && !unsandboxed) {
			const rule = ("rule" in response && response.rule) || suggestedRule;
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

	captureContextWithSystem(messages: unknown[]): void {
		this.pendingTrace = { contextMessages: messages, timestamp: Date.now() };
	}

	captureBeforeProviderRequest(payload: unknown): void {
		this.pendingTrace = {
			...this.pendingTrace,
			payload,
			timestamp: this.pendingTrace?.timestamp ?? Date.now(),
		};
	}

	captureAfterProviderResponse(status: number, headers: Record<string, string>): void {
		if (!this.pendingTrace) this.pendingTrace = { timestamp: Date.now() };
		this.pendingTrace.status = status;
		this.pendingTrace.responseHeaders = headers;
	}

	private previousTracedContextCount(parentId: string | null): number {
		const manager = this.session.sessionManager;
		let cursor = parentId;
		while (cursor) {
			const entry = manager.getEntry(cursor);
			if (!entry) break;
			if (entry.type === "compaction") return 0;
			const trace = this.traceStore.get(cursor);
			if (trace) return trace.contextMessages.length;
			cursor = entry.parentId;
		}
		return 0;
	}

	private persistAssistantMetadata(
		message: Extract<AgentSessionEvent, { type: "message_end" }>["message"],
		timing: MessageTiming,
		capture?: RawTraceCapture,
	): void {
		const manager = this.session.sessionManager;
		// pi 1.7 emits message_end BEFORE synchronously appending its message. A microtask
		// runs after that append, before the agent loop resumes. Capture the manager and
		// match the message object, not just the leaf: another listener may append metadata.
		// Plain custom entries advance the parent chain but never enter model context;
		// getBranch/fork retain them and compaction preserves the original history.
		queueMicrotask(() => {
			try {
				const leaf = manager.getLeafEntry();
				const entry =
					leaf?.type === "message" && leaf.message === message
						? leaf
						: manager
								.getBranch()
								.findLast((candidate) => candidate.type === "message" && candidate.message === message);
				if (!entry) {
					log.warn("could not persist assistant timing: message entry not found");
					return;
				}
				if (capture) {
					const prevCount = this.previousTracedContextCount(entry.parentId);
					const raw = message as { provider?: unknown; model?: unknown; usage?: unknown };
					const trace = extractTraceFromCapture(entry.id, capture, prevCount, {
						provider: typeof raw.provider === "string" ? raw.provider : undefined,
						model: typeof raw.model === "string" ? raw.model : undefined,
						usage: toUsage(raw.usage),
					});
					this.traceStore.record(trace);
				}
				manager.appendCustomEntry(MESSAGE_TIMING_ENTRY, { messageEntryId: entry.id, ...timing });
			} catch (error) {
				log.error("could not persist assistant metadata", error);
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
			case "agent_start":
				this.currentRunAssistantError = false;
				if (this.state.status !== "running") this.emit({ type: "run_started" });
				return;
			case "agent_settled": {
				this.currentAssistantItemId = undefined;
				this.firstAssistantDeltaAt = undefined;
				this.pendingTrace = undefined;
				const outcome: SessionRunOutcome = event.aborted || this.currentRunAssistantError ? "error" : "completed";
				this.currentRunAssistantError = false;
				this.emit({ type: "run_settled", aborted: event.aborted, outcome });
				this.emitContextUsage();
				this.emitBranches();
				this.resumePendingChanges();
				if (!event.aborted) void this.maybeNameSession();
				return;
			}
			case "message_start": {
				const message = event.message as { role: string };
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
				const message = event.message as { role: string };
				if (message.role === "toolResult") return;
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
					const capture = this.pendingTrace;
					this.pendingTrace = undefined;
					this.persistAssistantMetadata(event.message, timing, capture);
				}
				const item = this.decorateMessage(messageToItem(message, id, false, resolveToolSource, timing), event.message);
				if (item) {
					if (item.kind === "assistant") {
						this.currentRunAssistantError =
							item.stopReason === "error" || item.stopReason === "aborted" || Boolean(item.errorMessage);
					}
					this.emit({ type: "item_replaced", item });
				}
				if (message.role === "user") this.emitBranches();
				if (message.role === "assistant") {
					this.currentAssistantItemId = undefined;
					this.firstAssistantDeltaAt = undefined;
					this.emitContextUsage();
				}
				return;
			}
			case "tool_execution_start":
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
								source: this.toolSourceResolver()(event.toolName),
							}
						: {}),
				});
				return;
			case "tool_execution_update": {
				const row = this.toolViews.get(event.toolCallId);
				if (row) {
					row.result = event.partialResult;
					row.partial = true;
					this.scheduleToolView(event.toolCallId, "result");
				}
				const { output } = toolResultOutput(event.partialResult);
				const display = subagentDisplayFromResult(event.partialResult);
				this.emit({
					type: "tool_updated",
					toolCallId: event.toolCallId,
					output,
					...(display ? { display } : {}),
				});
				return;
			}
			case "tool_execution_end": {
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
				const display = subagentDisplayFromResult(event.result);
				this.emit({
					type: "tool_ended",
					toolCallId: event.toolCallId,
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
				this.emit({ type: "compaction_ended", errorMessage: event.errorMessage });
				if (event.result) {
					// pi (still in 1.7.0) appends compaction entries without an entry_appended event; item ids are entry
					// ids, so a later entry_appended for the same entry only replaces this item.
					const entry = this.session.sessionManager.getBranch().findLast((e) => e.type === "compaction");
					if (entry) for (const item of projectHistory([entry]).items) this.emit({ type: "item_added", item });
				}
				if (event.errorMessage && !event.aborted) {
					this.emit({ type: "notification", level: "error", message: event.errorMessage });
				}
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
	return source.replace(/^npm:/, "").replace(/^extension:/, "");
}

export type { Interaction };
