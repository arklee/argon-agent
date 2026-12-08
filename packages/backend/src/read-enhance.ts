import { readFile } from "node:fs/promises";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { resolveToolPath } from "./tool-path.ts";

const TRAILING_NOTICE_RE = /(\n\n\[(?:Showing lines |\d+ more lines in file\.|[^\]]*lines truncated)[^\]]*\])+$/;
const PREFIX = /^\s*\d+\| /;
export const READ_LINE_NUMBERS_PROMPT =
	"Read output prefixes each line with its line number followed by `| `. That prefix is not part of the file: never include it in edit oldText/newText.";

export function addLineNumbers(text: string, startLine = 1): string {
	if (!text || /^\[Line \d+ is .*exceeds .*limit\. Use bash:/.test(text) || /^Read image file \[/.test(text))
		return text;
	const noticeMatch = TRAILING_NOTICE_RE.exec(text);
	const body = noticeMatch ? text.slice(0, noticeMatch.index) : text;
	const footer = noticeMatch ? text.slice(noticeMatch.index) : "";
	return (
		body
			.split("\n")
			.map((line, idx) => `${startLine + idx}| ${line}`)
			.join("\n") + footer
	);
}

export function stripReadPrefixes(text: string): string | undefined {
	const lines = text.split("\n");
	if (!lines.some((line) => line.trim()) || !lines.every((line) => !line.trim() || PREFIX.test(line))) return undefined;
	return lines.map((line) => line.replace(PREFIX, "")).join("\n");
}

export function createReadEnhanceExtension(): ExtensionFactory {
	return (pi) => {
		pi.on("before_agent_start", (event) => {
			const forced = event.systemPromptOptions.forceSystemPrompt;
			if (forced !== undefined)
				return { systemPrompt: forced ? `${forced}\n\n${READ_LINE_NUMBERS_PROMPT}` : READ_LINE_NUMBERS_PROMPT };
			event.systemPromptOptions.sections.read_line_numbers = READ_LINE_NUMBERS_PROMPT;
		});
		pi.on("tool_call", async (event, ctx) => {
			if (event.toolName !== "edit" || typeof event.input.path !== "string" || !Array.isArray(event.input.edits))
				return;
			let content: string;
			try {
				content = await readFile(resolveToolPath(event.input.path, ctx.cwd), "utf8");
			} catch {
				return;
			}
			for (const item of event.input.edits) {
				if (!item || typeof item !== "object" || typeof item.oldText !== "string" || typeof item.newText !== "string")
					continue;
				const oldText = stripReadPrefixes(item.oldText);
				if (oldText === undefined || content.includes(item.oldText)) continue;
				item.oldText = oldText;
				item.newText = stripReadPrefixes(item.newText) ?? item.newText;
			}
		});
		pi.on("tool_result", (event) => {
			if (event.toolName !== "read" || event.isError || event.content.some((b) => b.type === "image")) return;
			const textIdx = event.content.findIndex((b) => b.type === "text" && b.text.length > 0);
			if (textIdx === -1) return;
			const rawOffset = (event.input as { offset?: unknown } | undefined)?.offset;
			const startLine = typeof rawOffset === "number" && rawOffset >= 1 ? Math.floor(rawOffset) : 1;
			return {
				content: event.content.map((block, idx) =>
					idx === textIdx && block.type === "text" ? { ...block, text: addLineNumbers(block.text, startLine) } : block,
				),
			};
		});
	};
}
