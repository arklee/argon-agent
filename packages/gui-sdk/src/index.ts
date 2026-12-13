/** Public GUI contracts (D57). External clients get all runtime values from activate(host). */
import type * as React from "react";
import type { ConversationProps } from "./conversation.ts";
import type {
	ComposerMenuEntry,
	ComposerPillEntry,
	GuiComposer,
	GuiDialogs,
	GuiFiles,
	GuiIcons,
	GuiStyles,
	GuiUi,
	IconName,
} from "./primitives.ts";
import type { Renderers } from "./renderers.ts";
import type { Subagents } from "./subagents.ts";

export type * from "./conversation.ts";
export type * from "./primitives.ts";
export type * from "./renderers.ts";
export type * from "./subagents.ts";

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
type Item<S extends Scope> = { id: string; order?: number; component: React.ComponentType<SlotProps<S>> };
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
}
export interface Gui {
	/** UI5. Only used in sessions without the built-in subagent tools. */
	readonly subagents?: Subagents;
	/** Available since UI4. Feature-test independently on older hosts. */
	readonly Conversation?: React.FunctionComponent<ConversationProps>;
	readonly renderers?: Renderers;
	readonly icons?: GuiIcons;
	readonly styles?: GuiStyles;
	readonly dialogs?: GuiDialogs;
	readonly composer?: GuiComposer;
	readonly files?: GuiFiles;
	readonly signal: AbortSignal;
	add<K extends keyof SlotMap>(slot: K, item: SlotMap[K]): Dispose;
	onDispose(cleanup: Dispose): Dispose;
	useT(): Text;
}

/** Shared surface. The v1 host keeps its existing helpers alongside this API. */
export interface GuiHost {
	readonly React: typeof React;
	readonly gui: Gui;
	readonly ui: GuiUi;
	notify(level: "info" | "success" | "warning" | "error", message: string): void;
}
