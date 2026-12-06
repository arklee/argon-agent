// Argon: extract only the wire protocol from GrokDictationController; Argon owns
// credentials, lifecycle and client-fed audio instead of extension UI/microphone.
export function dictationUrl(language?: string): string {
	const url = new URL("wss://api.x.ai/v1/stt");
	url.searchParams.set("sample_rate", "16000");
	url.searchParams.set("encoding", "pcm");
	url.searchParams.set("interim_results", "true");
	url.searchParams.set("endpointing", "400");
	if (language) url.searchParams.set("language", language);
	return url.toString();
}

// Argon: extracted finalized-segment semantics; omit UI partial rendering.
export function receiveTranscript(event: Record<string, unknown>, finalized: string[]): string | undefined {
	if (event.type === "transcript.partial") {
		if (typeof event.text !== "string" || typeof event.is_final !== "boolean" || typeof event.speech_final !== "boolean")
			throw new Error("Invalid partial");
		if (event.is_final) finalized.push(event.text);
	} else if (event.type === "transcript.done") {
		if (typeof event.text !== "string") throw new Error("Invalid transcript");
		return event.text.trim() ? event.text : finalized.filter(Boolean).join(" ");
	}
	return undefined;
}
