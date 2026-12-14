/**
 * Types for Argon's GUI extension API (protocol version 1, host API version 1).
 * Reference only: copy what you need into your extension, or `/// <reference path="…" />` this file.
 * Argon only adds to these; a breaking change bumps `ArgonUiHello.version` / `ExtensionHost.version`.
 *
 * The backend half talks over pi's event bus (`pi.events`). Register GUI channels after `argon:ui:hello`.
 * System notifications need no GUI handshake; unsupported hosts ignore them.
 */

// ── Backend: pi.events channels ─────────────────────────────────────────────

/** Argon → extension, after the session binds extensions and again after every reload. */
export interface ArgonUiHello {
	version: 1;
	/** Absent on older backends: treat as session. */
	scope?: "session" | "global";
}

/** 1–128 chars, chosen by the extension; recommended `author.extension`. */
export type Namespace = string;

/** `argon:ui:serve`: methods the frontend reaches with `call()`. Later registrations replace earlier ones. */
export interface ArgonUiServe {
	namespace: Namespace;
	/** Must resolve to a JSON value. A thrown error's message goes back to the caller. Times out after 60 s. */
	handle(method: string, params: unknown): unknown | Promise<unknown>;
}

/** `argon:ui:state`: kept in the session state, restored on reconnect. Omit `state` to delete. */
export interface ArgonUiState {
	namespace: Namespace;
	state?: unknown;
}

/** `argon:ui:event`: transient push, not replayed after a disconnect. */
export interface ArgonUiEvent {
	namespace: Namespace;
	name: string;
	data?: unknown;
}

/** Slots a sandboxed script can declare. Trusted modules register in code instead. */
export type ContributedSlot =
	| { slot: "sidePanel.tab"; id: string; title: string }
	| { slot: "settings.section"; id: string; title: string; description?: string };

/** `argon:ui:client`: declares the frontend. Give `module`, `path`, or both. */
export interface ArgonUiClient {
	namespace: Namespace;
	/** Absolute path on the backend machine to a trusted ES module (`export default activate`). UTF-8, ≤ 2 MiB, no imports. */
	module?: string;
	/** Absolute path on the backend machine to a sandboxed browser script. UTF-8, ≤ 2 MiB, no imports. */
	path?: string;
	/** Always emit an array, even [] for module-only clients. Optional here for source compatibility.
	 * At most 16; id matches /^[a-z0-9][a-z0-9._-]{0,63}$/i, title ≤ 80, description ≤ 200. */
	contributes?: ContributedSlot[];
}

/** Live request. Reuse namespace and id to replace; omit id for a one-off. */
export interface ArgonNotificationShow {
	namespace: Namespace;
	id?: string;
	title: string;
	body?: string;
	level?: "info" | "success" | "warning" | "error";
	silent?: boolean;
}

export interface ArgonNotificationClose {
	namespace: Namespace;
	id: string;
}

export interface ArgonUiChannels {
	"argon:notifications:show": ArgonNotificationShow;
	"argon:notifications:close": ArgonNotificationClose;
	"argon:ui:hello": ArgonUiHello;
	"argon:ui:serve": ArgonUiServe;
	"argon:ui:state": ArgonUiState;
	"argon:ui:event": ArgonUiEvent;
	"argon:ui:client": ArgonUiClient;
}

// ── Frontend: trusted module ────────────────────────────────────────────────

/** The host's React. Use it; never bundle your own. Typed loosely so this file needs no @types/react. */
// biome-ignore lint/suspicious/noExplicitAny: reference typing without a React dependency
type ReactLike = any;
// biome-ignore lint/suspicious/noExplicitAny: component type without a React dependency
type Component<P = Record<string, never>> = (props: P) => any;

// Scoped API. Test host.gui at runtime; do not import this file in browser code.
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type Dispose = () => void;
export type Text = (key: string, values?: Record<string, string | number>) => string;
export type Label = string | ((t: Text) => string);
export type GuiErrorCode =
	| "invalid"
	| "conflict"
	| "unavailable"
	| "forbidden"
	| "offline"
	| "syncing"
	| "stale"
	| "unknown_outcome"
	| "failed";

export interface ExtensionPort {
	useState(): unknown;
	useEvent(name: string | undefined, listener: (data: unknown, name: string) => void): void;
	call(method: string, params?: Json): Promise<unknown>;
}
interface BoundScope {
	readonly key: string;
	readonly signal: AbortSignal;
	readonly extension?: ExtensionPort;
}
export interface SessionRef {
	readonly id: string;
	readonly cwd: string;
	readonly readOnly: boolean;
}
export interface SessionScope extends BoundScope {
	readonly kind: "session";
	readonly owner: SessionRef;
	readonly display: SessionRef;
	useOwnerStatus(): "idle" | "running";
}
export interface GlobalScope extends BoundScope {
	readonly kind: "global";
}
export type Scope = SessionScope | GlobalScope;
export type SlotProps<S extends Scope> = { readonly scope: S };
type Item<S extends Scope> = { id: string; order?: number; component: Component<SlotProps<S>> };
export type BuiltinIconName =
	| "puzzle"
	| "target"
	| "compass"
	| "bot"
	| "file"
	| "folder"
	| "git-branch"
	| "terminal"
	| "sparkles"
	| "wrench"
	| "settings"
	| "search"
	| "check"
	| "x"
	| "plus"
	| "pencil"
	| "play"
	| "pause"
	| "square"
	| "info"
	| "alert-triangle"
	| "alert-circle"
	| "clock"
	| "list-todo"
	| "layers"
	| "code"
	| "globe"
	| "message-square";

export type IconName = BuiltinIconName | (string & {});

export interface GuiIcons {
	register(name: string, svg: string): Dispose;
}

export interface GuiStyles {
	add(css: string): Dispose;
}

export type PillTone = "default" | "accent" | "success" | "warning" | "danger";

export interface ComposerPillItem {
	readonly id: string;
	readonly label: string;
	readonly description?: string;
	readonly icon?: IconName;
	readonly tone?: PillTone;
	readonly disabled?: boolean;
	onSelect?(): void;
}

export interface ComposerPillView {
	readonly label: string;
	readonly title?: string;
	readonly icon?: IconName;
	readonly tone?: PillTone;
	readonly active?: boolean;
	readonly items?: readonly ComposerPillItem[];
	readonly popover?: Component<{ readonly scope: SessionScope; close(): void }>;
	onClick?(): void;
}

export interface ComposerPillEntry {
	readonly id: string;
	readonly order?: number;
	usePill(scope: SessionScope): ComposerPillView | null | undefined;
}

/** One row of the composer's "+" menu. */
export interface ComposerMenuItemView {
	readonly label: string;
	/** Short hint shown after the label, e.g. what selecting the row does now. */
	readonly description?: string;
	readonly icon?: IconName;
	/** Set for on/off rows: the host shows a check mark while true. */
	readonly checked?: boolean;
	readonly disabled?: boolean;
	/**
	 * Slash command name without "/" (e.g. "goal"). The host puts it at the start of the draft and keeps the
	 * rest of the draft as its arguments, replacing a command already there. Used instead of `onSelect`.
	 */
	readonly command?: string;
	onSelect?(): void;
}

export interface ComposerMenuEntry {
	readonly id: string;
	readonly order?: number;
	/** React hook, called only while the menu is open. Return null to hide the row. */
	useMenuItem(scope: SessionScope): ComposerMenuItemView | null | undefined;
}

export interface ConfirmOptions {
	readonly title: string;
	readonly description?: string;
	readonly confirmLabel?: string;
	readonly cancelLabel?: string;
	readonly danger?: boolean;
}

export type PromptOptions = {
	readonly title: string;
	readonly description?: string;
	readonly placeholder?: string;
	readonly defaultValue?: string;
	readonly submitLabel?: string;
	readonly cancelLabel?: string;
} & (
	| { readonly multiline?: false; readonly secret?: boolean }
	| { readonly multiline?: boolean; readonly secret?: false }
);

export interface SelectOption {
	readonly value: string;
	readonly label: string;
	readonly description?: string;
	readonly group?: string;
}

export interface SelectOptions {
	readonly title: string;
	readonly description?: string;
	readonly placeholder?: string;
	readonly options: readonly SelectOption[];
	readonly current?: string;
}

export interface GuiDialogs {
	confirm(scope: Scope, options: ConfirmOptions): Promise<boolean>;
	prompt(scope: Scope, options: PromptOptions): Promise<string | undefined>;
	select(scope: Scope, options: SelectOptions): Promise<string | undefined>;
}

export interface MentionItem {
	readonly id: string;
	readonly name: string;
	readonly label?: string;
	readonly description?: string;
	readonly badge?: string;
}

export interface MentionQuery {
	readonly query: string;
	readonly atStart: boolean;
	readonly signal: AbortSignal;
}

export type MentionSource = (
	scope: SessionScope,
	input: MentionQuery,
) => readonly MentionItem[] | Promise<readonly MentionItem[]>;

export interface GuiComposer {
	getText(scope: SessionScope): string;
	setText(scope: SessionScope, text: string): void;
	insertText(scope: SessionScope, text: string): void;
	registerMention(source: MentionSource): Dispose;
}

export interface OpenFileOptions {
	readonly path: string;
	readonly line?: number;
	readonly endLine?: number;
}

export interface GuiFiles {
	open(scope: SessionScope, options: OpenFileOptions): Promise<void>;
}

export interface GuiIconProps {
	readonly name: IconName;
	readonly className?: string;
}

export interface SlotMap {
	"composer.action": Item<SessionScope>;
	"composer.pill": ComposerPillEntry;
	/** A row of the composer's "+" menu, under the host's own rows. */
	"composer.menu": ComposerMenuEntry;
	"composer.status": Item<SessionScope>;
	"sidePanel.tab": Item<SessionScope> & { title: Label; icon?: IconName };
	"settings.section": { title: Label; description?: Label; icon?: IconName } & (
		| ({ scope: "global" } & Item<GlobalScope>)
		| ({ scope: "session" } & Item<SessionScope>)
	);
	/** A floating overlay inside the main window (Web and desktop). Feature-test with `"useOverlay" in host.gui`. */
	"overlay.window": FloatingEntry;
	/**
	 * A native floating window over the desktop (macOS / Windows). Only where `gui.desktopWindows`
	 * exists; otherwise add() throws "unavailable". Never falls back to the window overlay: register both
	 * and pick one with `useEnabled` if you want either.
	 */
	/**
	 * A look for pets (the built-in one lists them next to imported skins). Data only, no component. At most
	 * 16 MB of images per skin, 512 frames per state.
	 */
	"pet.skin": {
		id: string;
		order?: number;
		title: Label;
		/** Display box at 100 %, CSS px, 16–512. Default 128 × 128. */
		size?: { width: number; height: number };
		states: Partial<Record<PetSkinState, PetSkinAnimation>> & { idle: PetSkinAnimation };
	};
	"overlay.desktop": FloatingEntry & {
		/** Let clicks pass through areas outside `data-overlay-hit` / `data-overlay-drag` elements. Default true. */
		clickThrough?: boolean;
	};
}

/** The host owns placement, dragging and the user's hide switch; the whole frame receives pointer events. */
export interface FloatingEntry {
	id: string;
	order?: number;
	title: Label;
	icon?: IconName;
	/** Initial size in CSS pixels (capped at 480×560); `useOverlay().resize` changes it later. */
	size: { width: number; height: number };
	/** Called as a hook by the host; return false to keep the overlay closed. */
	useEnabled?(): boolean;
	/** Elements marked `data-overlay-drag` move the overlay when dragged; a short press still clicks. */
	component: Component<SlotProps<GlobalScope>>;
}

/** Only inside an overlay's component. */
export interface OverlayApi {
	/** "window": inside the main window; "desktop": a native floating window. */
	readonly kind: "window" | "desktop";
	/** Render into these instead of the globals. */
	readonly window: Window;
	readonly document: Document;
	/** Resize within the cap; the bottom centre stays in place. */
	resize(size: { width: number; height: number }): void;
	/** Open a session of the current environment in the main window. Unknown ids are ignored. */
	openSession(sessionId: string): void;
	/** Desktop only: restore and focus the main window. */
	showMain?(): void;
}

/** Sessions of the current environment that need the user's eye. */
export interface ActivitySession {
	readonly id: string;
	readonly title: string;
	/** awaiting: waiting for the user; completed / error: finished and not yet viewed. */
	readonly status: "awaiting" | "running" | "completed" | "error";
	readonly cwd: string;
}

/** States a pet skin can draw; only `idle` is required, the rest fall back to it. */
export type PetSkinState = "idle" | "sleep" | "working" | "attention" | "done" | "error" | "drag" | "poke";
/** One frame of a sprite sheet, in sheet pixels; `duration` in ms. */
export interface PetSkinFrame {
	x: number;
	y: number;
	w: number;
	h: number;
	duration: number;
}
/**
 * An image as a `data:image/png|gif|webp|svg+xml` URL (no remote URLs), or a sprite sheet with its frames.
 * SVG is shown through <img>, so it cannot run script.
 */
export type PetSkinAnimation =
	| string
	| { sheet: string; frames: readonly PetSkinFrame[]; direction?: "forward" | "reverse" | "pingpong" };
/** A skin as the host passes it on: validated, title resolved, images as data URLs. */
export interface PetSkinInfo {
	readonly id: string;
	readonly title: string;
	readonly size: { readonly width: number; readonly height: number };
	readonly states: Readonly<
		Partial<
			Record<
				PetSkinState,
				| { kind: "image"; url: string }
				| { kind: "sheet"; url: string; frames: readonly PetSkinFrame[]; direction: "forward" | "reverse" | "pingpong" }
			>
		>
	>;
}

/** A reminder routed to an overlay instead of (or besides) a system notification. */
export interface Reminder {
	/** Same key as the system notification it stands for; close(key) withdraws it. */
	readonly key: string;
	readonly sessionId?: string;
	readonly kind: "completed" | "input" | "error" | "extension";
	/** Already reduced to the user's content-preview level. */
	readonly title: string;
	readonly body?: string;
	/** For extension reminders: the extension's namespace. */
	readonly source?: string;
}

export interface ReminderHandlers {
	show(reminder: Reminder): void;
	close(key: string): void;
}

export interface GuiReminders {
	/**
	 * Hook, only inside an overlay component: offer this overlay as a reminder channel while mounted. The user
	 * picks at most one channel in the notification settings; only that one receives reminders.
	 */
	useChannel(handlers: ReminderHandlers): void;
}

/** Host-rendered approval for a session's pending request. Place it; the host answers. */
export interface ApprovalCardProps {
	sessionId: string;
	/** Called once nothing answerable is left (answered here or elsewhere). */
	onDone?(): void;
}

export interface GuiActivity {
	/** Most urgent first: awaiting, running, error, completed. */
	useSessions(): readonly ActivitySession[];
}

/** Read-only conversation supplied by a trusted module. Times are Unix milliseconds. */
export interface ConversationMessage {
	readonly id: string;
	readonly role: "user" | "assistant" | "notice";
	readonly text: string;
	readonly timestamp: number;
	readonly streaming?: boolean;
}
export interface ConversationSnapshot {
	readonly messages: readonly ConversationMessage[];
	readonly running?: boolean;
}
export interface ConversationSource {
	/** Return the same immutable object until the data changes. */
	getSnapshot(): ConversationSnapshot;
	subscribe(listener: () => void): Dispose;
}
export interface ConversationProps {
	readonly scope: SessionScope;
	readonly source: ConversationSource;
	readonly compact?: boolean;
}

/** A single display record, with no access to the session or approval controls. */
export interface ToolRecord {
	readonly toolCallId: string;
	readonly parentToolCallId?: string;
	readonly name: string;
	readonly source: string;
	readonly args?: unknown;
	readonly argsText?: string;
	readonly status: "pending" | "running" | "done" | "error" | "blocked";
	readonly output?: string;
}
export interface MessageRecord {
	readonly id: string;
	readonly customType: string;
	readonly timestamp: number;
	readonly text?: string;
}
export interface Renderers {
	/** Exact pi package source (npm:… or git:…) plus tool name. */
	tool(entry: { source: string; name: string; component: Component<{ tool: ToolRecord }> }): Dispose;
	/** Use your namespace or namespace:subtype. */
	message(entry: { customType: string; component: Component<{ message: MessageRecord }> }): Dispose;
}

/** A provider owns these ids within one parent session. Omit unsupported actions, including after completion. */
export interface SubagentItem {
	readonly id: string;
	readonly handle: string;
	readonly agent: string;
	readonly description: string;
	readonly status: "queued" | "running" | "completed" | "failed" | "stopped" | "interrupted";
	readonly activity?: string;
	readonly resultPreview?: string;
	readonly error?: string;
	readonly conversation?: ConversationSource;
	readonly stop?: () => Promise<void>;
	readonly steer?: (text: string) => Promise<void>;
}

/** A pure projection of this extension's session state. Actions can use the bound scope's extension port. */
export type SubagentSource = (state: unknown, scope: SessionScope) => readonly SubagentItem[];

export interface Subagents {
	register(source: SubagentSource): Dispose;
}

export interface Gui {
	readonly activity?: GuiActivity;
	/** Present where "overlay.desktop" is available. */
	readonly desktopWindows?: { readonly maxOpen: number };
	/**
	 * Bring the main window forward and open Settings at one of this extension's own "settings.section" items
	 * (by its id); any other id opens the general page.
	 */
	openSettings?(sectionId?: string): void;
	/** Skins registered with "pet.skin" by any extension, for a pet to offer. */
	readonly petSkins?: { useSkins(): readonly PetSkinInfo[] };
	/** Offer an overlay as the reminder channel. */
	readonly reminders?: GuiReminders;
	/**
	 * Answers ordinary tool approvals and network access in place (one at a time, real clicks only, after a
	 * short delay); asks, plans, dialogs, sandbox escapes and escalation show a button that opens the session.
	 */
	readonly ApprovalCard?: Component<ApprovalCardProps>;
	readonly useOverlay?: () => OverlayApi;
	/** UI5. Only used in sessions without the built-in subagent tools. */
	readonly subagents?: Subagents;
	readonly signal: AbortSignal;
	readonly Conversation?: Component<ConversationProps>;
	readonly renderers?: Renderers;
	readonly icons?: GuiIcons;
	readonly styles?: GuiStyles;
	readonly dialogs?: GuiDialogs;
	readonly composer?: GuiComposer;
	readonly files?: GuiFiles;
	add<K extends keyof SlotMap>(slot: K, item: SlotMap[K]): Dispose;
	onDispose(cleanup: Dispose): Dispose;
	useT(): Text;
}

export interface SidePanelTabEntry {
	id: string;
	title: string;
	/** Default 100: after the built-in tabs. */
	order?: number;
	component: Component<{ cwd: string }>;
}

export interface SettingsSectionEntry {
	id: string;
	title: string;
	description?: string;
	/** Default 1000: end of the settings sidebar. */
	order?: number;
	component: Component;
}

/** Shown only in sessions that loaded this extension. */
export interface ComposerEntry {
	id: string;
	/** Default 100: after the built-in entries. */
	order?: number;
	component: Component<{ sessionId: string }>;
}

export interface ExtensionHost {
	version: 1;
	readonly gui?: Gui;
	namespace: Namespace;
	React: ReactLike;
	/** App components: Badge, Button, Input, Textarea, Switch, Select*, Dialog*, DropdownMenu*, Popover*, Tooltip*, Tabs*, Collapsible*, ScrollArea, Icon. */
	ui: Record<string, Component<Record<string, unknown>>>;
	/** Ids get the prefix `ext:<namespace>:`. Returns an unregister function; all entries unregister on unload. */
	registerSlot(slot: "sidePanel.tab", entry: SidePanelTabEntry): () => void;
	registerSlot(slot: "settings.section", entry: SettingsSectionEntry): () => void;
	/** Button in the composer's left toolbar. Suggested: ui.Button variant "ghost", size "xs". */
	registerSlot(slot: "composer.action", entry: ComposerEntry): () => void;
	/** Bar or card right above the composer; return null when there is nothing to show. */
	registerSlot(slot: "composer.status", entry: ComposerEntry): () => void;
	/** Calls this extension's `argon:ui:serve` handler. */
	call<T = unknown>(method: string, params?: unknown): Promise<T>;
	/** Hook: this extension's `argon:ui:state`. */
	useExtensionState<T = unknown>(): T | undefined;
	/** Hook: this extension's `argon:ui:event`s; `name` undefined subscribes to all. */
	useExtensionEvent(name: string | undefined, listener: (data: unknown, name: string) => void): void;
	/** Hook. */
	useHostContext(): { sessionId?: string; cwd?: string; language: string };
	notify(level: "info" | "success" | "warning" | "error", message: string): void;
}

/** The trusted module's default export. May return a cleanup function. */
export type Activate = (host: ExtensionHost) => undefined | (() => void);

// ── Frontend: sandboxed script (`window.argon`) ─────────────────────────────

export interface SandboxArgon {
	version: 1;
	context: { namespace: Namespace; slot: ContributedSlot["slot"]; id: string; cwd?: string; language: string };
	call<T = unknown>(method: string, params?: unknown): Promise<T>;
	getState<T = unknown>(): T | undefined;
	/** Each `on*` returns an unsubscribe function. */
	onState(cb: (state: unknown) => void): () => void;
	onEvent(name: string | undefined, cb: (data: unknown, name: string) => void): () => void;
	onTheme(cb: () => void): () => void;
}
