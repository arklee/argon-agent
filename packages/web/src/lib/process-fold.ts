/**
 * How a turn's process (thoughts, tool calls, commentary) folds by default. A per-browser preference
 * (decisions D12), saved in localStorage like the theme:
 * - "expanded": never folds by itself.
 * - "auto": open while the turn runs, folded once it ends with an answer.
 * - "collapsed": folded from the start; the header carries the live status.
 */

import { useSyncExternalStore } from "react";

export type ProcessFoldMode = "expanded" | "auto" | "collapsed";

const KEY = "argon.processFold";
const MODES: readonly ProcessFoldMode[] = ["expanded", "auto", "collapsed"];
const listeners = new Set<() => void>();

export function getProcessFoldMode(): ProcessFoldMode {
	try {
		const value = localStorage.getItem(KEY);
		return MODES.includes(value as ProcessFoldMode) ? (value as ProcessFoldMode) : "auto";
	} catch {
		return "auto";
	}
}

export function setProcessFoldMode(mode: ProcessFoldMode): void {
	try {
		if (mode === "auto") localStorage.removeItem(KEY);
		else localStorage.setItem(KEY, mode);
	} catch {
		// Storage unavailable: the choice lasts for this page only.
	}
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	const onStorage = (event: StorageEvent) => {
		if (event.key === KEY) listener();
	};
	window.addEventListener("storage", onStorage);
	return () => {
		listeners.delete(listener);
		window.removeEventListener("storage", onStorage);
	};
}

export function useProcessFoldMode(): ProcessFoldMode {
	return useSyncExternalStore(subscribe, getProcessFoldMode, () => "auto");
}
