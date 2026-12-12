import { t } from "@/i18n";
import { latestNewSessionDraft } from "@/lib/drafts";
import { FOLDERLESS, targetOf } from "@/lib/folderless";
import { useSidePanel } from "@/stores/side-panel";
/**
 * App store. Holds UI-facing state only; session state comes from the shared SessionMirror,
 * which owns ordering, gap detection and resync. Nothing here does IO except through AgentClient.
 */

import {
	type AgentClient,
	AgentClientError,
	type AgentConfig,
	type AgentConfigInfo,
	type AgentModeInfo,
	type AvailableToolInfo,
	type ConnectionState,
	type ContextBreakdownSnapshot,
	type EnvironmentInfo,
	type ImageData,
	type InteractionResponse,
	type LiveHttpExchange,
	type McpAction,
	type McpExposure,
	type Methods,
	type ModelFeatureInfo,
	type ModelInfo,
	type ModelRef,
	type OnboardingState,
	type PermissionMode,
	type PresetInfo,
	type ProjectPrefs,
	type ProjectTrustDecision,
	SessionMirror,
	type SessionState,
	type SessionSummary,
	type SessionTreeSnapshot,
	type ThinkingLevel,
	type TuiAction,
	type TuiActionResult,
	WebSocketAgentClient,
} from "@argon/shared";
import { toast } from "sonner";
import { create } from "zustand";
import { type ConnectionConfig, clearConnectionConfig } from "@/lib/connection";
import { sessionListRefresh } from "@/lib/session-list-refresh";
import { groupByProject, visibleProjects } from "@/lib/session-order";
import { SessionRetention } from "@/lib/session-retention";
import { canSaveMax } from "@/lib/thinking-options";
import { clearTranscriptCache } from "@/lib/transcript/cache";
import {
	clearUnseenSession,
	type UnseenSessions,
	updateUnseenFromState,
	updateUnseenFromSummaries,
} from "@/lib/unseen-sessions";
import { useGlobalExtensionUi } from "@/slots/global-ui";
import { useDesktop } from "@/stores/desktop";
import { useSettings } from "@/stores/settings";

interface AppState {
	addProjectOpen: boolean;
	setAddProjectOpen(open: boolean): void;
	/** Pick and add a project folder: native OS dialog on local desktop, else the in-app folder browser. */
	promptAddProject(): Promise<void>;
	/** Add a project folder (backend path) and start a session in it. */
	addProject(cwd: string): Promise<void>;
	/**
	 * New session in `target` (a project's cwd, or FOLDERLESS from lib/folderless.ts), else the current project or
	 * "No folder"; with neither available, asks for a project.
	 */
	newSession(target?: string): Promise<void>;
	connection: ConnectionState | undefined;
	environment: EnvironmentInfo | undefined;
	sessions: SessionSummary[];
	sessionStates: Record<string, SessionState>;
	activeSessionId: string | undefined;
	/** Child subagent session id -> parent session target for the "Back" button. */
	subagentParents: Record<string, { sessionId: string; sessionPath?: string }>;
	projects: ProjectPrefs[];
	search: string;
	showHidden: boolean;
	unloadedSessions: Record<string, true>;
	/** Sessions catching up after a reconnect; writes wait until they are current (SessionMirror.isSyncing). */
	syncingSessions: Record<string, true>;
	/** Background sessions that finished or failed and have not been viewed yet. */
	unseenSessions: UnseenSessions;
	modelScopes: Record<string, { scoped: (ModelRef & { thinkingLevel?: ThinkingLevel })[]; warnings: string[] } | null>;
	refreshModelScope(cwd: string): Promise<void>;
	/** Archiving shows a toast with an undo action. */
	setArchived(summary: SessionSummary, archived: boolean): Promise<void>;
	setPinned(summary: SessionSummary, pinned: boolean): Promise<void>;
	clearDiagnostics(): Promise<void>;
	composerDrafts: Record<string, string>;
	/** Extension writes to a composer (capability "editor.text"), queued until that session's composer applies them. */
	editorWrites: Record<string, { op: "set" | "insert"; text: string }[]>;
	/** Tell the backend what a composer holds, for extensions' getEditorText (capability "editor.text"). */
	reportEditorText(sessionId: string, text: string): void;
	refreshProjects(): Promise<void>;
	updateProject(prefs: ProjectPrefs): Promise<void>;
	duplicateSession(summary: SessionSummary): Promise<void>;
	deleteSession(summary: SessionSummary): Promise<void>;
	forkMessage(sessionId: string, itemId: string): Promise<void>;
	switchBranch(sessionId: string, itemId: string, direction: -1 | 1): Promise<void>;
	getSessionTree(sessionId: string): Promise<SessionTreeSnapshot | undefined>;
	getContextBreakdown(sessionId: string): Promise<ContextBreakdownSnapshot | undefined>;
	getLiveHttpExchange(sessionId: string, entryId: string): Promise<LiveHttpExchange | null>;
	navigateSessionTree(
		sessionId: string,
		params: { targetId: string; toLatestLeaf?: boolean },
	): Promise<{ cancelled: boolean; editorText?: string } | undefined>;
	setTreeEntryLabel(sessionId: string, entryId: string, label?: string): Promise<boolean>;
	cloneBranch(sessionId: string, leafId: string): Promise<void>;
	models: ModelInfo[];
	agentConfig: AgentConfigInfo | undefined;
	presets: PresetInfo[];
	agentModes: AgentModeInfo[];
	availableTools: AvailableToolInfo[];
	/** Model-specific features the preset editor can override (D29 revision). */
	presetFeatures: ModelFeatureInfo[];
	presetsEnabled: boolean;
	/** Backend onboarding progress (D35); undefined until loaded or on backends without "onboarding". */
	onboarding?: { state: OnboardingState; currentVersion: number };
	openingSession: boolean;
	mcpPanelOpen: boolean;

	connect(config: ConnectionConfig): void;
	reconnectNow(): void;
	disconnect(): void;
	refreshSessions(): Promise<void>;
	refreshModels(): Promise<void>;
	refreshPresets(): Promise<void>;
	saveAgentConfig(config: AgentConfig): Promise<boolean>;
	applyPreset(params: Methods["presets.apply"]["params"]): Promise<AgentConfigInfo | undefined>;
	refreshOnboarding(): Promise<void>;
	updateOnboarding(params: Methods["onboarding.update"]["params"]): Promise<void>;
	hasCapability(capability: string): boolean;
	openSession(summary: SessionSummary): Promise<void>;
	inspectSubagentSession(sessionPath: string): Promise<SessionState | undefined>;
	openSubagentSession(sessionPath: string): Promise<void>;
	returnToParent(childSessionId: string): Promise<void>;
	/** `target`: a project's cwd, or FOLDERLESS for a new folderless session. */
	createSession(target: string): Promise<void>;
	clearActiveSession(): void;
	setMcpPanelOpen(open: boolean): void;
	compact(customInstructions?: string): Promise<void>;
	/** Clears the queue and returns the removed messages, oldest first. */
	clearQueue(): Promise<string[]>;
	/** Promotes all queued messages to steering messages. */
	steerQueue(): Promise<void>;
	editMessage(itemId: string, text: string): Promise<void>;
	/** Resume the last turn after a failed or stopped model request, keeping its tool calls (`sessions.continue`). */
	continueTurn(): Promise<void>;
	renameSession(name: string, summary?: SessionSummary): Promise<void>;
	sendPrompt(
		text: string,
		streamingBehavior?: "steer" | "followUp",
		images?: ImageData[],
		targetSessionId?: string,
	): Promise<void>;
	/**
	 * A new turn's prompt on its way to the backend, shown at once instead of after the round trip. It is
	 * shown only while the session still has `userCount` user messages: the real one replaces it.
	 */
	sendingPrompt: { sessionId: string; text: string; userCount: number } | undefined;
	abort(sessionId?: string): Promise<void>;
	respond(interactionId: string, response: InteractionResponse, sessionId?: string): Promise<void>;
	/** Drive a `tui` interaction (decisions D27). Undefined when it could not be sent. */
	tuiAction(
		interactionId: string,
		revision: number,
		action: TuiAction,
		sessionId?: string,
	): Promise<TuiActionResult | undefined>;
	setModel(model: ModelRef): Promise<void>;
	setThinkingLevel(level: ThinkingLevel): Promise<void>;
	setPermissionMode(mode: PermissionMode): Promise<void>;
	mcpAction(server: string, action: McpAction | "exposure", exposure?: McpExposure): Promise<void>;
	setSkillEnabled(path: string, enabled: boolean): Promise<void>;
	reloadSessionResources(): Promise<void>;
	setProjectTrust(cwd: string, decision: ProjectTrustDecision): Promise<void>;
}

let client: AgentClient | undefined;
let mirror: SessionMirror | undefined;
let listRefresh: ReturnType<typeof sessionListRefresh> | undefined;
let retention: SessionRetention | undefined;
let disposers: Array<() => void> = [];

type MentionRoute = { kind: "mention"; target: string } | { kind: "prompt"; text: string };

/**
 * A leading `@target message` goes straight to that subagent (`subagents.mention`) when target is an
 * agent name or an earlier run's name / session id in this session; `@main ` forces the main model.
 * Anything else (file references like `@src/a.ts`, unknown names, a bare `@name`) is a normal prompt.
 */
async function routeMention(
	c: AgentClient,
	state: SessionState,
	text: string,
	streamingBehavior: "steer" | "followUp" | undefined,
	imageCount: number,
): Promise<MentionRoute> {
	const match = /^@([A-Za-z0-9][\w.-]*)\s+(\S[\s\S]*)$/.exec(text);
	if (!match) return { kind: "prompt", text };
	const token = match[1]!;
	if (token.toLowerCase() === "main") return { kind: "prompt", text: match[2]! };
	const key = token.toLowerCase();
	if (c.hasCapability("subagents.async")) {
		// Background subagents: `@handle` reaches one of this session's subagents and `@type` starts one, even
		// while the main agent runs (nothing waits on the parent).
		if (imageCount > 0) return { kind: "prompt", text };
		if (state.subagents?.some((record) => record.handle.toLowerCase() === key || record.id === token)) {
			return { kind: "mention", target: token };
		}
	} else if (streamingBehavior || imageCount > 0 || state.status !== "idle") {
		return { kind: "prompt", text };
	}
	for (const item of state.items) {
		if (item.kind !== "assistant") continue;
		for (const block of item.blocks) {
			if (block.type !== "toolCall" || block.display?.kind !== "subagent") continue;
			for (const run of block.display.runs) {
				if (run.runName?.toLowerCase() === key || run.sessionId === token) return { kind: "mention", target: token };
			}
		}
	}
	try {
		const { agents } = await c.request("subagents.list", { cwd: state.cwd });
		if (agents.some((agent) => agent.name.toLowerCase() === key)) return { kind: "mention", target: token };
	} catch {
		// Fall back to a normal prompt.
	}
	return { kind: "prompt", text };
}

export function getClient(): AgentClient {
	if (!client) throw new Error(t("notifications.notConnected"));
	return client;
}

const LAST_SESSION_KEY = (envId: string) => `argon.lastSession.${envId}`;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function activeLoadedSessionId(rethrow = false): Promise<string | undefined> {
	const id = useApp.getState().activeSessionId;
	const m = mirror;
	if (!id || !m) return undefined;
	if (!m.isUnloaded(id)) return id;
	try {
		const state = await m.reopen(id);
		if (m !== mirror || useApp.getState().activeSessionId !== id) return undefined;
		return state.sessionId;
	} catch (error) {
		if (rethrow) throw error;
		toast.error(t("notifications.openSession", { error: errorMessage(error) }));
		return undefined;
	}
}

function refreshActiveModelScope(): void {
	const state = useApp.getState();
	const cwd = state.activeSessionId ? state.sessionStates[state.activeSessionId]?.cwd : undefined;
	if (cwd) void state.refreshModelScope(cwd);
}

async function loadedId(summary: SessionSummary) {
	if (summary.loaded || !summary.sessionPath) return summary.sessionId;
	if (!mirror) throw new Error(t("notifications.notConnected"));
	return (await mirror.open(summary.sessionPath)).sessionId;
}

async function activatePath(path: string, draft?: string, fromSessionId?: string) {
	const m = mirror;
	if (!m) throw new Error(t("notifications.notConnected"));
	const state = await m.open(path);
	if (m !== mirror || (fromSessionId && useApp.getState().activeSessionId !== fromSessionId)) return;
	useApp.setState((s) => ({
		activeSessionId: state.sessionId,
		composerDrafts: draft === undefined ? s.composerDrafts : { ...s.composerDrafts, [state.sessionId]: draft },
	}));
	const env = useApp.getState().environment;
	if (env) localStorage.setItem(LAST_SESSION_KEY(env.id), path);
	if (fromSessionId) toast(t("notifications.switchedSession"));
}

function clearSending(sending: AppState["sendingPrompt"]): void {
	if (sending && useApp.getState().sendingPrompt === sending) useApp.setState({ sendingPrompt: undefined });
}

export const useApp = create<AppState>((set, get) => ({
	sendingPrompt: undefined,
	addProjectOpen: false,
	setAddProjectOpen: (addProjectOpen) => set({ addProjectOpen }),
	async promptAddProject() {
		const s = get();
		const defaultPath = s.sessions[0]?.cwd ?? s.projects[0]?.cwd;
		const picked = await useDesktop.getState().pickLocalDirectory(defaultPath);
		if (picked === undefined) {
			set({ addProjectOpen: true });
			return;
		}
		if (picked === null) return;
		try {
			await get().addProject(picked);
		} catch (error) {
			toast.error(errorMessage(error));
		}
	},
	async addProject(cwd) {
		await getClient().request("projects.update", { cwd, addedAt: Date.now(), hidden: false });
		await get().refreshProjects();
		await get().createSession(cwd);
	},
	async newSession(requested) {
		const s = get();
		if (s.openingSession) return;
		// No folder asked for: the folder with an unsent new-session draft wins, so "New session" brings it back.
		const target =
			requested ??
			usableTarget(latestNewSessionDraft(s.environment?.id)) ??
			currentProject() ??
			(s.hasCapability("sessions.folderless") ? FOLDERLESS : undefined);
		const active = s.activeSessionId ? s.sessionStates[s.activeSessionId] : undefined;
		// Already on an empty session there: reuse it instead of piling up blank ones.
		if (target && active && targetOf(active) === target && active.items.length === 0 && active.status === "idle") {
			document.querySelector<HTMLTextAreaElement>("#argon-composer")?.focus();
			return;
		}
		// A blank session left there earlier is not listed in the sidebar; go back to it rather than make another.
		const blank = Object.values(s.sessionStates).find(
			(state) =>
				targetOf(state) === target &&
				state.items.length === 0 &&
				state.status === "idle" &&
				!mirror?.isUnloaded(state.sessionId),
		);
		if (target && blank && mirror) {
			const state = await mirror.attach(blank.sessionId).catch(() => undefined);
			if (state) {
				set({ activeSessionId: state.sessionId });
				return;
			}
		}
		if (!target) {
			void s.promptAddProject();
			return;
		}
		await s.createSession(target).catch(() => undefined);
	},
	connection: undefined,
	environment: undefined,
	sessions: [],
	projects: [],
	search: "",
	showHidden: false,
	unloadedSessions: {},
	syncingSessions: {},
	unseenSessions: {},
	modelScopes: {},
	composerDrafts: {},
	editorWrites: {},
	sessionStates: {},
	activeSessionId: undefined,
	subagentParents: {},
	models: [],
	agentConfig: undefined,
	presets: [],
	agentModes: [],
	availableTools: [],
	presetFeatures: [],
	presetsEnabled: true,
	onboarding: undefined,
	openingSession: false,
	mcpPanelOpen: false,

	connect(config) {
		get().disconnect();
		client = new WebSocketAgentClient({ url: config.url, token: config.token, clientName: "argon-web" });
		mirror = new SessionMirror(client);
		const c = client;
		const m = mirror;
		let lastInstanceId: string | undefined;
		const cache = new SessionRetention(m, () => {
			const { activeSessionId, sendingPrompt, subagentParents } = get();
			const panel = useSidePanel.getState();
			return {
				connected: c.connection.status === "connected",
				activeSessionId,
				sendingId: sendingPrompt?.sessionId,
				detailId:
					activeSessionId && panel.open && panel.tab === "subagents"
						? panel.subagentDetailByParent[activeSessionId]
						: undefined,
				parents: subagentParents,
				globalClients: useGlobalExtensionUi.getState().clients,
			};
		});
		retention = cache;
		const applyList = (sessions: SessionSummary[]) => {
			cache.listed(sessions);
			set((s) => ({
				sessions,
				unseenSessions: updateUnseenFromSummaries(
					s.unseenSessions,
					s.sessions,
					sessions,
					s.sessionStates,
					s.activeSessionId,
				),
			}));
			const { activeSessionId, sessionStates, environment } = get();
			const path = activeSessionId ? sessionStates[activeSessionId]?.sessionPath : undefined;
			if (
				activeSessionId &&
				m.isUnloaded(activeSessionId) &&
				path &&
				!sessions.some((session) => session.sessionPath === path)
			) {
				get().clearActiveSession();
				if (environment && localStorage.getItem(LAST_SESSION_KEY(environment.id)) === path)
					localStorage.removeItem(LAST_SESSION_KEY(environment.id));
			}
		};

		const pendingStates = new Map<string, SessionState | undefined>();
		let flushHandle: { raf: number; timer: ReturnType<typeof setTimeout> } | undefined;
		const applyMirrorState = (sessionId: string, state: SessionState | undefined) => {
			set((s) => {
				const next = { ...s.sessionStates };
				const unloadedSessions = { ...s.unloadedSessions };
				if (m.isUnloaded(sessionId)) unloadedSessions[sessionId] = true;
				else delete unloadedSessions[sessionId];
				const syncingSessions = { ...s.syncingSessions };
				if (state && m.isSyncing(sessionId)) syncingSessions[sessionId] = true;
				else delete syncingSessions[sessionId];
				if (state) next[sessionId] = state;
				else delete next[sessionId];
				const activeGone = !state && s.activeSessionId === sessionId;
				const activeSessionId = activeGone ? undefined : s.activeSessionId;
				let subagentParents = s.subagentParents;
				if (!state && subagentParents[sessionId]) {
					subagentParents = { ...subagentParents };
					delete subagentParents[sessionId];
				}
				const unseenSessions =
					cache.evicting === sessionId
						? s.unseenSessions
						: updateUnseenFromState(s.unseenSessions, sessionId, s.sessionStates[sessionId], state, activeSessionId);
				let sendingPrompt = s.sendingPrompt;
				if (sendingPrompt?.sessionId === sessionId) {
					const userCount = state ? state.items.reduce((n, item) => n + Number(item.kind === "user"), 0) : -1;
					if (!state || state.status === "running" || userCount !== sendingPrompt.userCount) {
						sendingPrompt = undefined;
					}
				}
				return {
					subagentParents,
					unloadedSessions,
					syncingSessions,
					unseenSessions,
					sessionStates: next,
					activeSessionId,
					sendingPrompt,
				};
			});
		};
		const flushPendingStates = () => {
			if (flushHandle) {
				cancelAnimationFrame(flushHandle.raf);
				clearTimeout(flushHandle.timer);
				flushHandle = undefined;
			}
			if (pendingStates.size === 0) return;
			const entries = [...pendingStates];
			pendingStates.clear();
			for (const [id, st] of entries) applyMirrorState(id, st);
		};
		// rAF pauses in hidden windows; the timer keeps unread markers and status current there.
		const schedulePendingFlush = () => {
			if (flushHandle) return;
			flushHandle = { raf: requestAnimationFrame(flushPendingStates), timer: setTimeout(flushPendingStates, 100) };
		};
		disposers.push(() => {
			pendingStates.clear();
			if (flushHandle) {
				cancelAnimationFrame(flushHandle.raf);
				clearTimeout(flushHandle.timer);
				flushHandle = undefined;
			}
		});

		disposers.push(
			useGlobalExtensionUi.subscribe((s, prev) => {
				if (s.clients !== prev.clients) cache.schedule();
			}),
			useApp.subscribe((s, prev) => {
				if (s.activeSessionId !== prev.activeSessionId && s.activeSessionId) cache.touch(s.activeSessionId);
				else if (s.activeSessionId !== prev.activeSessionId || s.sendingPrompt !== prev.sendingPrompt) cache.schedule();
			}),
			useSidePanel.subscribe((s, prev) => {
				if (s.open !== prev.open || s.tab !== prev.tab || s.subagentDetailByParent !== prev.subagentDetailByParent)
					cache.schedule();
			}),
			m.subscribe((sessionId, state) => {
				// A running session can emit dozens of events per frame (tool output, text deltas). The mirror still
				// reduces every event; only the store update is coalesced to one per frame. New, removed and
				// non-running states apply at once so code awaiting attach/open sees them synchronously.
				const previous = get().sessionStates[sessionId];
				if (!state || m.isUnloaded(sessionId)) useSidePanel.getState().forgetViews(sessionId);
				if (!state) cache.forget(sessionId);
				else if (!previous) cache.touch(sessionId);
				else if (state.status === "idle") cache.schedule();
				if (state && previous && state.status === "running") {
					pendingStates.set(sessionId, state);
					schedulePendingFlush();
					return;
				}
				// A short run can finish before the first frame. Publish its running state for unread tracking.
				if (!state || previous?.status === "running") pendingStates.delete(sessionId);
				flushPendingStates();
				applyMirrorState(sessionId, state);
			}),
			m.onEditorText((sessionId, event) => {
				set((s) => ({
					editorWrites: {
						...s.editorWrites,
						[sessionId]: [...(s.editorWrites[sessionId] ?? []), { op: event.op, text: event.text }],
					},
				}));
			}),
			m.onNotification((_sessionId, event) => {
				const show = event.level === "error" ? toast.error : event.level === "warning" ? toast.warning : toast;
				show(event.message);
			}),
			c.onGlobalEvent((event) => {
				useSettings.getState().onGlobalEvent(event);
				if (event.type === "backend_error") {
					const key = event.fatal ? "notifications.backendRestarting" : "notifications.backendError";
					toast.error(t(key, { error: event.message }), { id: `backend-error:${event.message}` });
				}
				if (event.type === "providers_changed") {
					void get().refreshModels();
					refreshActiveModelScope();
				}
				if (event.type === "projects_changed") void get().refreshProjects();
				if (event.type === "session_requested" && get().activeSessionId === event.fromSessionId)
					void activatePath(event.sessionPath, undefined, event.fromSessionId).catch((e) =>
						toast.error(errorMessage(e)),
					);
				if (event.type === "sessions_changed" || event.type === "session_unloaded") listRefresh?.notify();
			}),
			c.onConnectionChange((connection) => {
				listRefresh?.dispose();
				listRefresh =
					connection.status === "connected"
						? sessionListRefresh(async () => (await c.request("sessions.list", {})).sessions, applyList)
						: undefined;
				set({ connection });
				if (connection.status === "connected") {
					if (lastInstanceId !== undefined && connection.instanceId !== lastInstanceId)
						useSidePanel.getState().forgetViews();
					lastInstanceId = connection.instanceId;
					set({ environment: connection.environment });
					void get().refreshSessions();
					void get().refreshModels();
					refreshActiveModelScope();
					void get().refreshPresets();
					void get().refreshOnboarding();
					void get().refreshProjects();
					void useSettings.getState().refreshTools(true);
					void restoreLastSession(connection.environment.id);
				}
				if (connection.status === "failed" && connection.error.code === "unauthorized") {
					clearConnectionConfig();
				}
			}),
		);
		set({ connection: c.connection });

		const restoreLastSession = async (envId: string) => {
			if (get().activeSessionId) return;
			const sessionPath = localStorage.getItem(LAST_SESSION_KEY(envId));
			if (!sessionPath) return;
			try {
				const state = await m.open(sessionPath);
				if (m === mirror && !get().activeSessionId) set({ activeSessionId: state.sessionId });
			} catch (error) {
				if (
					m === mirror &&
					error instanceof AgentClientError &&
					error.code === "not_found" &&
					localStorage.getItem(LAST_SESSION_KEY(envId)) === sessionPath
				)
					localStorage.removeItem(LAST_SESSION_KEY(envId));
			}
		};
	},

	reconnectNow() {
		client?.reconnectNow?.();
	},

	disconnect() {
		retention?.dispose();
		retention = undefined;
		useSidePanel.getState().forgetViews();
		clearTranscriptCache();
		listRefresh?.dispose();
		listRefresh = undefined;
		for (const dispose of disposers) dispose();
		disposers = [];
		mirror?.dispose();
		client?.close();
		useSettings.getState().reset();
		client = undefined;
		mirror = undefined;
		set({
			connection: undefined,
			environment: undefined,
			addProjectOpen: false,
			sessionStates: {},
			activeSessionId: undefined,
			subagentParents: {},
			sessions: [],
			projects: [],
			search: "",
			showHidden: false,
			unloadedSessions: {},
			syncingSessions: {},
			unseenSessions: {},
			modelScopes: {},
			composerDrafts: {},
			editorWrites: {},
			sendingPrompt: undefined,
		});
	},

	async refreshSessions() {
		return listRefresh?.refresh();
	},

	async refreshPresets() {
		if (!client) return;
		try {
			const res = await client.request("presets.get", { sessionId: get().activeSessionId });
			set({
				agentConfig: res.config,
				presets: res.presets,
				agentModes: res.modes,
				availableTools: res.tools,
				presetFeatures: res.features,
				presetsEnabled: res.enabled,
			});
		} catch (error) {
			console.warn("presets.get failed", error);
		}
	},

	async saveAgentConfig(config) {
		if (!client) return false;
		try {
			await client.request("presets.save", { config });
			await get().refreshPresets();
			return true;
		} catch (error) {
			toast.error(t("notifications.save", { error: errorMessage(error) }));
			return false;
		}
	},

	async applyPreset(params) {
		if (!client) return undefined;
		try {
			const { config } = await client.request("presets.apply", params);
			await get().refreshPresets();
			return config;
		} catch (error) {
			toast.error(t("notifications.save", { error: errorMessage(error) }));
			return undefined;
		}
	},

	async refreshOnboarding() {
		const c = client;
		if (!c?.hasCapability("onboarding")) {
			set({ onboarding: undefined });
			return;
		}
		try {
			const res = await c.request("onboarding.get", {});
			if (client === c) set({ onboarding: res });
		} catch (error) {
			console.warn("onboarding.get failed", error);
		}
	},

	async updateOnboarding(params) {
		const c = client;
		if (!c?.hasCapability("onboarding")) return;
		try {
			const { state } = await c.request("onboarding.update", params);
			const current = get().onboarding;
			if (client === c) set({ onboarding: { state, currentVersion: current?.currentVersion ?? state.version } });
		} catch (error) {
			toast.error(t("notifications.save", { error: errorMessage(error) }));
		}
	},

	reportEditorText(sessionId, text) {
		if (!client?.hasCapability("editor.text")) return;
		client.request("sessions.reportEditorText", { sessionId, text }).catch(() => undefined);
	},

	hasCapability(capability) {
		return client?.hasCapability(capability as never) ?? false;
	},

	async refreshModelScope(cwd) {
		const c = client;
		if (!c) return;
		try {
			const { scoped, scopeWarnings } = await c.request("models.list", { cwd });
			if (client === c)
				set((s) => ({
					modelScopes: {
						...s.modelScopes,
						[cwd]: scoped === undefined ? null : { scoped, warnings: scopeWarnings ?? [] },
					},
				}));
		} catch (error) {
			toast.error(t("notifications.loadModels", { error: errorMessage(error) }));
		}
	},
	async setArchived(summary, archived) {
		const c = client;
		const { activeSessionId, sessionStates, environment } = get();
		const wasActive = Boolean(activeSessionId && sessionStates[activeSessionId]?.sessionPath === summary.sessionPath);
		try {
			await getClient().request("sessions.setArchived", { sessionPath: summary.sessionPath, archived });
			if (client !== c) return;
			await get().refreshSessions();
		} catch (error) {
			toast.error(errorMessage(error));
			return;
		}
		if (!archived || client !== c) return;
		// Archiving the open conversation closes it, like delete; undo brings it back.
		if (wasActive && activeSessionId === get().activeSessionId) {
			get().clearActiveSession();
			if (environment && localStorage.getItem(LAST_SESSION_KEY(environment.id)) === summary.sessionPath)
				localStorage.removeItem(LAST_SESSION_KEY(environment.id));
		}
		toast(t("sessionMenu.archivedToast"), {
			action: {
				label: t("common.undo"),
				onClick: () =>
					client === c &&
					void get()
						.setArchived(summary, false)
						.then(() => (wasActive && client === c ? activatePath(summary.sessionPath) : undefined))
						.catch((e) => toast.error(errorMessage(e))),
			},
		});
	},
	async setPinned(summary, pinned) {
		try {
			await getClient().request("sessions.setPinned", { sessionPath: summary.sessionPath, pinned });
			await get().refreshSessions();
		} catch (error) {
			toast.error(errorMessage(error));
		}
	},
	async clearDiagnostics() {
		const sessionId = await activeLoadedSessionId();
		if (!client || !sessionId) return;
		await client.request("sessions.clearDiagnostics", { sessionId }).catch((error) => toast.error(errorMessage(error)));
	},

	async refreshModels() {
		if (!client) return;
		try {
			const { models } = await client.request("models.list", {});
			set({ models });
		} catch (error) {
			toast.error(t("notifications.loadModels", { error: errorMessage(error) }));
		}
	},

	async openSession(summary) {
		if (!mirror) return;
		set({ openingSession: true });
		try {
			const state =
				mirror.isUnloaded(summary.sessionId) || summary.loaded || !summary.sessionPath
					? await mirror.attach(summary.sessionId, summary.sessionPath)
					: await mirror.open(summary.sessionPath);
			set((s) => ({
				activeSessionId: state.sessionId,
				unseenSessions: clearUnseenSession(clearUnseenSession(s.unseenSessions, summary.sessionId), state.sessionId),
			}));
			const envId = get().environment?.id;
			if (envId && state.sessionPath) localStorage.setItem(LAST_SESSION_KEY(envId), state.sessionPath);
		} catch (error) {
			toast.error(t("notifications.openSession", { error: errorMessage(error) }));
		} finally {
			set({ openingSession: false });
		}
	},

	async inspectSubagentSession(sessionPath) {
		if (!mirror) return undefined;
		const currentId = get().activeSessionId;
		const currentState = currentId ? get().sessionStates[currentId] : undefined;
		// When already inspecting a read-only subagent, keep its parent session rather than pointing child -> child.
		const parentTarget = currentId
			? currentState?.readOnly
				? (get().subagentParents[currentId] ??
					(currentState.parentSessionId ? { sessionId: currentState.parentSessionId } : undefined))
				: { sessionId: currentId, sessionPath: currentState?.sessionPath }
			: undefined;
		const existing = Object.values(get().sessionStates).find(
			(s) => s.sessionPath === sessionPath && !mirror?.isUnloaded(s.sessionId),
		);
		try {
			const state = existing ?? (await mirror.open(sessionPath));
			retention?.touch(state.sessionId);
			if (parentTarget && parentTarget.sessionId !== state.sessionId) {
				set((s) => ({
					subagentParents: { ...s.subagentParents, [state.sessionId]: parentTarget },
				}));
			}
			return state;
		} catch (error) {
			toast.error(t("notifications.openSession", { error: errorMessage(error) }));
			return undefined;
		}
	},

	async openSubagentSession(sessionPath) {
		if (!mirror) return;
		const currentId = get().activeSessionId;
		const currentState = currentId ? get().sessionStates[currentId] : undefined;
		// When already inspecting a read-only subagent, keep its parent session rather than pointing child -> child.
		const parentTarget = currentId
			? currentState?.readOnly
				? (get().subagentParents[currentId] ??
					(currentState.parentSessionId ? { sessionId: currentState.parentSessionId } : undefined))
				: { sessionId: currentId, sessionPath: currentState?.sessionPath }
			: undefined;
		const existing = Object.values(get().sessionStates).find(
			(s) => s.sessionPath === sessionPath && !mirror?.isUnloaded(s.sessionId),
		);
		set({ openingSession: !existing });
		try {
			const state = existing ?? (await mirror.open(sessionPath));
			useSidePanel.getState().forgetViews(state.sessionId);
			set((s) => ({
				activeSessionId: state.sessionId,
				subagentParents:
					parentTarget && parentTarget.sessionId !== state.sessionId
						? { ...s.subagentParents, [state.sessionId]: parentTarget }
						: s.subagentParents,
			}));
		} catch (error) {
			toast.error(t("notifications.openSession", { error: errorMessage(error) }));
		} finally {
			set({ openingSession: false });
		}
	},

	async returnToParent(childSessionId) {
		if (!mirror) return;
		const remembered = get().subagentParents[childSessionId];
		const parentId = remembered?.sessionId ?? get().sessionStates[childSessionId]?.parentSessionId;
		const parentPath = remembered?.sessionPath;
		if (!parentId && !parentPath) return;
		set({ openingSession: true });
		try {
			let state: SessionState | undefined;
			if (parentId && get().sessionStates[parentId] && !mirror.isUnloaded(parentId)) {
				state = await mirror.attach(parentId);
			} else if (parentPath) {
				state = await mirror.open(parentPath);
			} else if (parentId) {
				state = await mirror.attach(parentId);
			}
			if (state) {
				useSidePanel.getState().forgetViews(childSessionId);
				set({ activeSessionId: state.sessionId });
			}
		} catch (error) {
			toast.error(t("notifications.openSession", { error: errorMessage(error) }));
		} finally {
			set({ openingSession: false });
		}
	},

	async createSession(target) {
		if (!mirror) return;
		set({ openingSession: true });
		try {
			const state = await mirror.create(target === FOLDERLESS ? { folderless: true } : { cwd: target });
			set({ activeSessionId: state.sessionId });
			const envId = get().environment?.id;
			if (envId && state.sessionPath) localStorage.setItem(LAST_SESSION_KEY(envId), state.sessionPath);
			void get().refreshSessions();
		} catch (error) {
			toast.error(t("notifications.createSession", { error: errorMessage(error) }));
			throw error;
		} finally {
			set({ openingSession: false });
		}
	},

	clearActiveSession() {
		set({ activeSessionId: undefined });
	},

	setMcpPanelOpen(open) {
		set({ mcpPanelOpen: open });
	},

	async compact(customInstructions) {
		const sessionId = await activeLoadedSessionId();
		if (!client || !sessionId) return;
		await client
			.request("sessions.compact", { sessionId, customInstructions })
			.catch((e) => toast.error(errorMessage(e)));
	},

	async clearQueue() {
		const sessionId = await activeLoadedSessionId();
		if (!client || !sessionId) return [];
		try {
			const { steering, followUp } = await client.request("sessions.clearQueue", { sessionId });
			return [...steering, ...followUp];
		} catch (error) {
			toast.error(errorMessage(error));
			return [];
		}
	},

	async steerQueue() {
		const sessionId = await activeLoadedSessionId();
		if (!client || !sessionId) return;
		try {
			const { steering, followUp } = await client.request("sessions.clearQueue", { sessionId });
			const all = [...steering, ...followUp];
			for (const text of all) {
				await client.request("sessions.prompt", {
					sessionId,
					clientMessageId: crypto.randomUUID(),
					text,
					streamingBehavior: "steer",
				});
			}
		} catch (error) {
			toast.error(errorMessage(error));
		}
	},

	async editMessage(itemId, text) {
		try {
			const sessionId = await activeLoadedSessionId(true);
			if (client?.connection.status !== "connected" || !sessionId) throw new Error(t("notifications.connectToSend"));
			const clientMessageId = crypto.randomUUID();
			await client.request("sessions.editMessage", { sessionId, itemId, text, clientMessageId });
		} catch (error) {
			toast.error(errorMessage(error));
			throw error;
		}
	},

	async continueTurn() {
		try {
			const sessionId = await activeLoadedSessionId(true);
			if (client?.connection.status !== "connected" || !sessionId) throw new Error(t("notifications.connectToSend"));
			await client.request("sessions.continue", { sessionId, clientMessageId: crypto.randomUUID() });
		} catch (error) {
			toast.error(errorMessage(error));
		}
	},

	async refreshProjects() {
		const c = client;
		if (!c) return;
		try {
			const { projects } = await c.request("projects.list", {});
			if (client === c) set({ projects });
		} catch (e) {
			toast.error(errorMessage(e));
		}
	},
	async updateProject(prefs) {
		await getClient()
			.request("projects.update", prefs)
			.catch((e) => toast.error(errorMessage(e)));
	},
	async renameSession(name, summary) {
		try {
			const sessionId = summary ? await loadedId(summary) : await activeLoadedSessionId();
			if (sessionId) await getClient().request("sessions.rename", { sessionId, name });
		} catch (e) {
			toast.error(errorMessage(e));
		}
	},
	async duplicateSession(summary) {
		try {
			const { sessionPath } = await getClient().request("sessions.clone", { sessionId: await loadedId(summary) });
			await activatePath(sessionPath);
		} catch (e) {
			toast.error(errorMessage(e));
		}
	},
	async deleteSession(summary) {
		const env = get().environment;
		const current = mirror;
		try {
			await getClient().request("sessions.delete", { sessionPath: summary.sessionPath });
			if (current !== mirror) return;
			clearTranscriptCache(summary.sessionId);
			void current?.detach(summary.sessionId, summary.sessionPath);
			set((s) => ({ unseenSessions: clearUnseenSession(s.unseenSessions, summary.sessionId) }));
			if (get().activeSessionId === summary.sessionId) get().clearActiveSession();
			if (env && localStorage.getItem(LAST_SESSION_KEY(env.id)) === summary.sessionPath)
				localStorage.removeItem(LAST_SESSION_KEY(env.id));
		} catch (e) {
			toast.error(errorMessage(e));
		}
	},
	async forkMessage(sessionId, itemId) {
		try {
			if (sessionId === get().activeSessionId) {
				const loaded = await activeLoadedSessionId();
				if (!loaded) return;
				sessionId = loaded;
			}
			const { sessionPath, text } = await getClient().request("sessions.fork", { sessionId, itemId });
			await activatePath(sessionPath, text);
		} catch (e) {
			toast.error(errorMessage(e));
		}
	},
	async switchBranch(sessionId, itemId, direction) {
		if (sessionId === get().activeSessionId) {
			const loaded = await activeLoadedSessionId();
			if (!loaded) return;
			sessionId = loaded;
		}
		await getClient()
			.request("sessions.switchBranch", { sessionId, itemId, direction })
			.catch((e) => toast.error(errorMessage(e)));
	},
	async getSessionTree(sessionId) {
		try {
			if (sessionId === get().activeSessionId) {
				const loaded = await activeLoadedSessionId();
				if (!loaded) return undefined;
				sessionId = loaded;
			}
			return await getClient().request("sessions.getTree", { sessionId });
		} catch (e) {
			toast.error(errorMessage(e));
			return undefined;
		}
	},
	async getContextBreakdown(sessionId) {
		if (!getClient().hasCapability("sessions.contextBreakdown")) return undefined;
		try {
			if (sessionId === get().activeSessionId) {
				const loaded = await activeLoadedSessionId();
				if (!loaded) return undefined;
				sessionId = loaded;
			}
			return await getClient().request("sessions.getContextBreakdown", { sessionId });
		} catch {
			return undefined;
		}
	},
	async getLiveHttpExchange(sessionId, entryId) {
		if (!getClient().hasCapability("sessions.liveHttp")) return null;
		try {
			if (sessionId === get().activeSessionId) {
				const loaded = await activeLoadedSessionId();
				if (!loaded) return null;
				sessionId = loaded;
			}
			const res = await getClient().request("sessions.getLiveHttpExchange", { sessionId, entryId });
			return res.exchange;
		} catch {
			return null;
		}
	},
	async navigateSessionTree(sessionId, params) {
		try {
			if (sessionId === get().activeSessionId) {
				const loaded = await activeLoadedSessionId();
				if (!loaded) return undefined;
				sessionId = loaded;
			}
			const result = await getClient().request("sessions.navigateTree", { sessionId, ...params });
			if (!result.cancelled) {
				set((s) => ({
					...(s.sendingPrompt?.sessionId === sessionId ? { sendingPrompt: undefined } : {}),
					...(result.editorText !== undefined
						? { composerDrafts: { ...s.composerDrafts, [sessionId]: result.editorText! } }
						: {}),
				}));
			}
			return result;
		} catch (e) {
			toast.error(errorMessage(e));
			return undefined;
		}
	},
	async setTreeEntryLabel(sessionId, entryId, label) {
		try {
			if (sessionId === get().activeSessionId) {
				const loaded = await activeLoadedSessionId();
				if (!loaded) return false;
				sessionId = loaded;
			}
			await getClient().request("sessions.setEntryLabel", { sessionId, entryId, label });
			return true;
		} catch (e) {
			toast.error(errorMessage(e));
			return false;
		}
	},
	async cloneBranch(sessionId, leafId) {
		try {
			if (sessionId === get().activeSessionId) {
				const loaded = await activeLoadedSessionId();
				if (!loaded) return;
				sessionId = loaded;
			}
			const { sessionPath } = await getClient().request("sessions.clone", { sessionId, leafId });
			await activatePath(sessionPath);
		} catch (e) {
			toast.error(errorMessage(e));
		}
	},
	async sendPrompt(text, streamingBehavior, images, targetSessionId) {
		let release: (() => void) | undefined;
		try {
			const sessionId = targetSessionId ?? (await activeLoadedSessionId(true));
			const c = client;
			if (c?.connection.status !== "connected" || !sessionId) throw new Error(t("notifications.connectToSend"));
			release = retention?.hold(sessionId);
			const clientMessageId = crypto.randomUUID();
			const state = get().sessionStates[sessionId];
			if (text.startsWith("@") && c.hasCapability("subagents.mention") && state) {
				const routed = await routeMention(c, state, text, streamingBehavior, images?.length ?? 0);
				if (c !== client) throw new Error(t("notifications.connectToSend"));
				if (routed.kind === "mention") {
					await c.request("subagents.mention", {
						sessionId,
						clientMessageId,
						target: routed.target,
						text,
					});
					return;
				}
				text = routed.text;
			}
			// Queued prompts (steer / follow-up) show in the queue, and commands may never become a message.
			const sending =
				state && state.status === "idle" && !text.startsWith("/")
					? { sessionId, text, userCount: state.items.filter((item) => item.kind === "user").length }
					: undefined;
			if (sending) set({ sendingPrompt: sending });
			try {
				const { disposition } = await c.request("sessions.prompt", {
					sessionId,
					clientMessageId,
					text,
					streamingBehavior,
					images: images?.length ? images : undefined,
				});
				// Handled by an extension command or queued: no user message will come.
				if (disposition !== "started") clearSending(sending);
			} catch (error) {
				clearSending(sending);
				throw error;
			}
		} catch (error) {
			// Lost after the request went out: the backend may have run it. Never resend automatically
			// (clientMessageId dedup does not outlive the session instance); let the user check first.
			if (error instanceof AgentClientError && (error.code === "disconnected" || error.code === "timeout"))
				toast.warning(t("composer.resultUnknown"), { duration: 10_000 });
			else toast.error(errorMessage(error));
			throw error;
		} finally {
			release?.();
		}
	},

	async abort(sessionId) {
		const targetSessionId = sessionId ?? get().activeSessionId;
		if (!client || !targetSessionId || mirror?.isUnloaded(targetSessionId)) return;
		await client.request("sessions.abort", { sessionId: targetSessionId }).catch((e) => toast.error(errorMessage(e)));
	},

	async respond(interactionId, response, sessionId) {
		const targetSessionId = sessionId ?? get().activeSessionId;
		// A session still syncing may show an interaction that was already answered elsewhere.
		if (!client || !targetSessionId || mirror?.isUnloaded(targetSessionId) || mirror?.isSyncing(targetSessionId))
			return;
		try {
			const { accepted } = await client.request("interactions.respond", {
				sessionId: targetSessionId,
				interactionId,
				response,
			});
			if (!accepted) toast.warning(t("notifications.answered"));
		} catch (error) {
			toast.error(errorMessage(error));
		}
	},

	async tuiAction(interactionId, revision, action, sessionId) {
		const targetSessionId = sessionId ?? get().activeSessionId;
		if (!client || !targetSessionId || mirror?.isUnloaded(targetSessionId) || mirror?.isSyncing(targetSessionId)) {
			return undefined;
		}
		try {
			const result = await client.request("interactions.tuiAction", {
				sessionId: targetSessionId,
				interactionId,
				revision,
				action,
			});
			// stale: a newer snapshot is on its way; gone: another client (or the extension) closed it.
			if (!result.ok && result.reason === "invalid") toast.error(result.message ?? t("tui.actionFailed"));
			return result;
		} catch (error) {
			toast.error(errorMessage(error));
			return undefined;
		}
	},

	async setModel(model) {
		const sessionId = await activeLoadedSessionId();
		if (!client || !sessionId) return;
		// The backend also saves it as the default for new sessions (decisions D49).
		await client.request("sessions.setModel", { sessionId, model }).catch((e) => toast.error(errorMessage(e)));
	},

	async setThinkingLevel(level) {
		const sessionId = await activeLoadedSessionId();
		if (!client || !sessionId) return;
		// A scoped model pattern can also request :max without going through the level picker.
		if (level === "max" && !canSaveMax(client.connection)) {
			toast.warning(t("thinking.maxRequiresUpgrade"));
			return;
		}
		// The backend remembers it for the session's model (decisions D49).
		await client.request("sessions.setThinkingLevel", { sessionId, level }).catch((e) => toast.error(errorMessage(e)));
	},

	async setPermissionMode(mode) {
		const sessionId = await activeLoadedSessionId();
		if (!client || !sessionId) return;
		await client.request("sessions.setPermissionMode", { sessionId, mode }).catch((e) => toast.error(errorMessage(e)));
	},

	async setSkillEnabled(path, enabled) {
		const sessionId = await activeLoadedSessionId();
		if (!sessionId || !client?.hasCapability("sessions.skills")) return;
		await client
			.request("sessions.setSkillEnabled", { sessionId, path, enabled })
			.catch((e) => toast.error(errorMessage(e)));
	},

	async reloadSessionResources() {
		const sessionId = await activeLoadedSessionId();
		if (!sessionId || !client?.hasCapability("sessions.reloadResources")) return;
		try {
			const { pending } = await client.request("sessions.reloadResources", { sessionId });
			if (pending) toast(t("skillPicker.reloadPending"));
			else toast.success(t("skillPicker.reloaded"));
		} catch (error) {
			toast.error(t("skillPicker.reloadFailed", { error: errorMessage(error) }));
		}
	},

	async mcpAction(server, action, exposure) {
		const sessionId = await activeLoadedSessionId();
		if (!client || !sessionId) return;
		try {
			const { error } = await client.request("sessions.mcpAction", { sessionId, server, action, exposure });
			if (error) toast.error(error);
		} catch (error) {
			toast.error(errorMessage(error));
		}
	},

	async setProjectTrust(cwd, decision) {
		if (!client) return;
		await client.request("projects.setTrust", { cwd, decision }).catch((e) => toast.error(errorMessage(e)));
	},
}));

/** The active session's project, else the top project in the sidebar. */
function currentProject(): string | undefined {
	const s = useApp.getState();
	const active = s.activeSessionId ? s.sessionStates[s.activeSessionId] : undefined;
	if (active?.cwd) return usableTarget(targetOf(active));
	return usableTarget(visibleProjects(groupByProject(s.sessions, s.projects, ""), false)[0]?.cwd);
}

/** FOLDERLESS only works with backends that offer folderless sessions (e.g. not an older remote one). */
function usableTarget(target: string | undefined): string | undefined {
	if (target !== FOLDERLESS) return target;
	return useApp.getState().hasCapability("sessions.folderless") ? target : undefined;
}

export function useActiveSession(): SessionState | undefined {
	return useApp((s) => (s.activeSessionId ? s.sessionStates[s.activeSessionId] : undefined));
}

// Track cwd rather than session identity: sessions in the same project share a scope.
useApp.subscribe((state, previous) => {
	const cwd = state.activeSessionId ? state.sessionStates[state.activeSessionId]?.cwd : undefined;
	const previousCwd = previous.activeSessionId ? previous.sessionStates[previous.activeSessionId]?.cwd : undefined;
	if (cwd && cwd !== previousCwd) void state.refreshModelScope(cwd);
	if (state.activeSessionId && state.activeSessionId in state.unseenSessions) {
		useApp.setState((s) => ({ unseenSessions: clearUnseenSession(s.unseenSessions, state.activeSessionId) }));
	}
});

export function useModelScope(cwd: string | undefined) {
	return useApp((state) => (cwd === undefined ? undefined : state.modelScopes[cwd]));
}
