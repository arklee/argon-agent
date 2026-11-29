import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { contentToText } from "../translate.ts";

const DEFAULT_MAX_CONTEXT_CHARS = 30_000;

/**
 * Extract a concise text summary of the parent conversation branch for `inherit_context: true`.
 * Includes user messages, assistant text replies, and compaction summaries while skipping verbose tool results.
 */
export function buildParentContext(entries: readonly SessionEntry[], maxChars = DEFAULT_MAX_CONTEXT_CHARS): string {
	const parts: string[] = [];
	for (const entry of entries) {
		if (entry.type === "message") {
			const msg = entry.message as { role?: string; content?: unknown };
			if (msg.role === "user") {
				const { text } = contentToText(msg.content as string | { type: string; text?: string }[] | undefined);
				if (text.trim()) parts.push(`[User]: ${text.trim()}`);
			} else if (msg.role === "assistant") {
				const { text } = contentToText(msg.content as string | { type: string; text?: string }[] | undefined);
				if (text.trim()) parts.push(`[Assistant]: ${text.trim()}`);
			}
		} else if (entry.type === "compaction") {
			const summary = (entry as { summary?: unknown }).summary;
			if (typeof summary === "string" && summary.trim()) {
				parts.push(`[Summary]: ${summary.trim()}`);
			}
		}
	}
	if (parts.length === 0) return "";

	let body = parts.join("\n\n");
	if (body.length > maxChars) {
		body = `[...earlier parent context truncated...]\n\n${body.slice(body.length - maxChars)}`;
	}

	return [
		"# Parent Conversation Context",
		"The following is the conversation history from the parent session that spawned you.",
		"Use it to understand prior context and decisions.",
		"",
		body,
		"",
		"---",
		"# Your Task",
		"",
	].join("\n");
}
