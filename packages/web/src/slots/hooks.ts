import { useEffect, useMemo } from "react";
import { getClient, useApp } from "@/stores/app";
import {
	isOwnerAvailable,
	type SlotEntry,
	type SlotName,
	setGlobalExtensions,
	sortedEntries,
	useSlots,
} from "./registry";

const noCapabilities: readonly string[] = [];

/**
 * The entries of a slot that are available now. `scope` "session" judges extensions by the session in view
 * (side panel, composer); "global" by the global policy (settings).
 */
export function useSlot<K extends SlotName>(slot: K, scope: "session" | "global" = "session"): SlotEntry<K>[] {
	const list = useSlots((s) => s.entries[slot]) as SlotEntry<K>[];
	const globalExtensions = useSlots((s) => s.globalExtensions);
	const capabilities = useApp((s) =>
		s.connection?.status === "connected" ? s.connection.capabilities : noCapabilities,
	);
	// Only `loadedExtensions`: subscribing to the whole session re-renders every slot host on each streamed event.
	// A subagent expanded into the main area is judged by its parent: the panels in view (Subagents among them)
	// belong to the parent, and a subagent never loads the subagent extension itself.
	const loaded = useApp((s) => {
		if (scope !== "session" || !s.activeSessionId) return undefined;
		const active = s.sessionStates[s.activeSessionId];
		const parentId = active?.readOnly
			? (s.subagentParents[s.activeSessionId]?.sessionId ?? active.parentSessionId)
			: undefined;
		const parent = parentId ? s.sessionStates[parentId] : undefined;
		return (parent ?? active)?.loadedExtensions;
	});
	return useMemo(
		() =>
			sortedEntries(list).filter((entry) =>
				isOwnerAvailable(entry.owner, {
					capabilities,
					session: loaded ? { loadedExtensions: loaded } : undefined,
					globalExtensions,
				}),
			),
		[list, capabilities, loaded, globalExtensions],
	);
}

/** Keeps the global extension policy current while connected. Mount once. */
export function useGlobalExtensionsSync(): void {
	const connection = useApp((s) => s.connection);
	useEffect(() => {
		if (connection?.status !== "connected") {
			setGlobalExtensions(undefined);
			return;
		}
		const client = getClient();
		let active = true;
		const refresh = async () => {
			try {
				const { items } = await client.request("extensions.list", {});
				if (active) setGlobalExtensions(items);
			} catch {
				// Leave the previous list; entries stay shown when unknown.
			}
		};
		void refresh();
		const unsubscribe = client.onGlobalEvent((event) => {
			if (event.type === "extensions_changed") void refresh();
		});
		return () => {
			active = false;
			unsubscribe();
		};
	}, [connection]);
}
