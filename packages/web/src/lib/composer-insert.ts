import type { DraggedPath } from "@/lib/file-drag";

/**
 * Insert text at the active session's composer caret from elsewhere in the UI (for example terminal
 * output sent to the conversation, decisions D26). The composer listens while it is mounted.
 */
const eventName = "argon:composer-insert";
let listeners = 0;

/** Returns whether a composer was there to take it. */
export function insertIntoComposer(text: string): boolean {
	window.dispatchEvent(new CustomEvent<string>(eventName, { detail: text }));
	return listeners > 0;
}

export function onComposerInsert(listener: (text: string) => void): () => void {
	const handler = (event: Event) => listener((event as CustomEvent<string>).detail);
	window.addEventListener(eventName, handler);
	listeners++;
	return () => {
		listeners--;
		window.removeEventListener(eventName, handler);
	};
}

const pathEventName = "argon:composer-add-path";

/**
 * Attach a file-tree entry to the active composer, as dropping it there would (`@ref`, or an image
 * attachment). Returns whether a composer was there to take it.
 */
export function addPathToComposer(item: DraggedPath): boolean {
	window.dispatchEvent(new CustomEvent<DraggedPath>(pathEventName, { detail: item }));
	return listeners > 0;
}

export function onComposerAddPath(listener: (item: DraggedPath) => void): () => void {
	const handler = (event: Event) => listener((event as CustomEvent<DraggedPath>).detail);
	window.addEventListener(pathEventName, handler);
	return () => window.removeEventListener(pathEventName, handler);
}
