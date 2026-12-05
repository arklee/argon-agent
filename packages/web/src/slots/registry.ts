import type { Capability, ExtensionInfo, SessionState } from "@argon/shared";
import type { TFunction } from "i18next";
import type { LucideIcon } from "lucide-react";
import type { ComponentType } from "react";
import { create } from "zustand";

/**
 * GUI slots (decisions D28). Every place an extension may add UI is a named slot; built-in features register
 * into the same slots. An entry belongs to an extension or a backend capability and is shown only while that
 * owner is available, so disabling an extension takes its menus with it.
 */

/** What decides whether an entry is shown; every field given must hold. No owner: always shown. */
export interface SlotOwner {
	/** Extension id as in ExtensionInfo.id, e.g. "builtin:subagent". */
	extension?: string;
	/** Backend capability the entry needs. */
	capability?: Capability;
}

/** Text resolved at render time so it follows the UI language. */
export type SlotLabel = (t: TFunction) => string;

/** Props of a side panel tab: the active session's project. */
export interface SidePanelTabProps {
	cwd: string;
}

/** The slot table. Each value is what one entry of that slot carries besides the common fields. */
export interface SlotMap {
	/** A tab of the right side panel (D26). */
	"sidePanel.tab": {
		icon: LucideIcon;
		title: SlotLabel;
		component: ComponentType<SidePanelTabProps>;
		/** Small indicator after the title (counts, progress). */
		badge?: ComponentType;
	};
	/** A page of the settings dialog. */
	"settings.section": {
		icon: LucideIcon;
		title: SlotLabel;
		description: SlotLabel;
		component: ComponentType;
	};
	/** Status bar or card rendered directly above the composer input box. */
	"composer.status": {
		component: ComponentType<{ session: SessionState }>;
	};
	/** Action button rendered in the composer's left toolbar. */
	"composer.action": {
		component: ComponentType<{ session: SessionState }>;
	};
}

export type SlotName = keyof SlotMap;

/** One registered entry. `order` sorts within the slot (lower first, ties by registration). */
export type SlotEntry<K extends SlotName> = SlotMap[K] & { id: string; owner?: SlotOwner; order?: number };

interface Registry {
	entries: { [K in SlotName]: SlotEntry<K>[] };
	/** Global extension policy (extensions.list), used where no session is in view. Undefined: not known. */
	globalExtensions?: ExtensionInfo[];
}

export const useSlots = create<Registry>(() => ({
	entries: { "sidePanel.tab": [], "settings.section": [], "composer.status": [], "composer.action": [] },
}));

/** Adds an entry to a slot; the returned function removes it. An entry with the same id is replaced. */
export function registerSlot<K extends SlotName>(slot: K, entry: SlotEntry<K>): () => void {
	useSlots.setState((s) => {
		const list = (s.entries[slot] as SlotEntry<K>[]).filter((x) => x.id !== entry.id);
		return { entries: { ...s.entries, [slot]: [...list, entry] } };
	});
	return () =>
		useSlots.setState((s) => ({
			entries: { ...s.entries, [slot]: (s.entries[slot] as SlotEntry<K>[]).filter((x) => x !== entry) },
		}));
}

export function setGlobalExtensions(items: ExtensionInfo[] | undefined): void {
	useSlots.setState({ globalExtensions: items });
}

/** What availability is judged against. */
export interface SlotContext {
	capabilities: readonly string[];
	/** The session in view, if any. */
	session?: Pick<SessionState, "loadedExtensions">;
	globalExtensions?: readonly ExtensionInfo[];
}

/**
 * Whether an owner is available. An extension counts as loaded when the session in view says so; without a
 * session (or from a backend that does not report it) the global policy decides; with neither, it is shown, so
 * older backends keep every menu they had.
 */
export function isOwnerAvailable(owner: SlotOwner | undefined, ctx: SlotContext): boolean {
	if (!owner) return true;
	if (owner.capability && !ctx.capabilities.includes(owner.capability)) return false;
	if (!owner.extension) return true;
	const id = owner.extension.toLowerCase();
	const loaded = ctx.session?.loadedExtensions;
	if (loaded) return loaded.some((x) => x.toLowerCase() === id);
	const global = ctx.globalExtensions?.find((x) => x.id.toLowerCase() === id);
	return global ? global.enabled : true;
}

/** Sorted entries of a slot, unfiltered. */
export function sortedEntries<K extends SlotName>(list: readonly SlotEntry<K>[]): SlotEntry<K>[] {
	return list
		.map((entry, index) => ({ entry, index }))
		.sort((a, b) => (a.entry.order ?? 0) - (b.entry.order ?? 0) || a.index - b.index)
		.map(({ entry }) => entry);
}
