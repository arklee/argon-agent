import type { CacheSnapshot } from "virtua";

interface ViewCache {
	turns: Map<string, boolean>;
	groups: Map<string, boolean>;
	heights?: CacheSnapshot;
}
const views = new Map<string, ViewCache>();

export function transcriptCache(id: string): ViewCache {
	const view = views.get(id) ?? { turns: new Map<string, boolean>(), groups: new Map<string, boolean>() };
	views.delete(id);
	views.set(id, view);
	if (views.size > 20) views.delete(views.keys().next().value!);
	return view;
}

/** Confirmed deletion only; omit id on backend change. Late unmounts write to the detached view. */
export function clearTranscriptCache(id?: string) {
	if (id === undefined) views.clear();
	else views.delete(id);
}
