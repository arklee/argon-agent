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
