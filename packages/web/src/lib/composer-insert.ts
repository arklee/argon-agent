/**
 * Insert text at the active session's composer caret from elsewhere in the UI (for example terminal
 * output sent to the conversation, decisions D26). The composer listens while it is mounted.
 */
const eventName = "argon:composer-insert";

export function insertIntoComposer(text: string): void {
	window.dispatchEvent(new CustomEvent<string>(eventName, { detail: text }));
}

export function onComposerInsert(listener: (text: string) => void): () => void {
	const handler = (event: Event) => listener((event as CustomEvent<string>).detail);
	window.addEventListener(eventName, handler);
	return () => window.removeEventListener(eventName, handler);
}
