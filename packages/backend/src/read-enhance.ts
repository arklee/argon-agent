import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

const TRAILING_NOTICE_RE = /(\n\n\[(?:Showing lines |[^\]]*lines truncated)[^\]]*\])$/;

/**
 * Prefix each line of `read` output with `lineNumber| `, preserving any trailing
 * pi truncation/range notice unnumbered.
 */
export function addLineNumbers(text: string, startLine = 1): string {
	if (!text) return text;
	const noticeMatch = TRAILING_NOTICE_RE.exec(text);
	const body = noticeMatch ? text.slice(0, noticeMatch.index) : text;
	const footer = noticeMatch ? noticeMatch[1] : "";

	const numbered = body
		.split("\n")
		.map((line, idx) => `${startLine + idx}| ${line}`)
		.join("\n");

	return numbered + footer;
}

export function createReadEnhanceExtension(): ExtensionFactory {
	return (pi) => {
		pi.on("tool_result", (event) => {
			if (event.toolName !== "read" || event.isError) return;
			const textIdx = event.content.findIndex((b) => b.type === "text" && b.text.length > 0);
			if (textIdx === -1) return;

			const rawOffset = (event.input as { offset?: unknown } | undefined)?.offset;
			const startLine = typeof rawOffset === "number" && rawOffset >= 1 ? Math.floor(rawOffset) : 1;

			const updated = event.content.map((block, idx) =>
				idx === textIdx && block.type === "text" ? { ...block, text: addLineNumbers(block.text, startLine) } : block,
			);
			return { content: updated };
		});
	};
}
