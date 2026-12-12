import type { AgentToolCallOutcome, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { renderReturnValue, textPrefix } from "./output.ts";
import type { VmRunOutcome, VmToolResult } from "./types.ts";

const OUTPUT_TRUNCATED_NOTE =
	"[output truncated: the output budget was reached here. Tool calls in this script already ran; do not re-run side-effecting calls just to see the missing output. Emit less, or re-run read-only code.]";
const MAX_ERROR_CHARS = 8_000;

/**
 * Convert a Pi `AgentToolCallOutcome` into a `VmToolResult` with structured value
 * and optional metadata for direct inspection.
 */
export function extractToolResult(
	outcome: AgentToolCallOutcome,
): { ok: true; result: VmToolResult } | { ok: false; error: string } {
	const textParts: string[] = [];
	const images: ImageContent[] = [];
	const blocks: NonNullable<VmToolResult["inspectBlocks"]> = [];

	for (const block of outcome.result.content ?? []) {
		if (block.type === "text") {
			textParts.push(block.text);
			if (block.text) blocks.push({ type: "text", text: block.text });
		} else if (block.type === "image") {
			const image: ImageContent = { type: "image", data: block.data, mimeType: block.mimeType };
			images.push(image);
			blocks.push(image);
		}
	}
	const inspectText = textParts.join("\n");

	if (outcome.isError) {
		return { ok: false, error: inspectText || "Tool call failed" };
	}

	const structured = outcome.result.structuredContent;
	if (structured !== undefined) {
		return {
			ok: true,
			result: {
				value: structured,
				...(inspectText ? { inspectText } : {}),
				...(images.length ? { inspectBlocks: blocks } : {}),
			},
		};
	}

	if (images.length === 1 && !inspectText) {
		return {
			ok: true,
			result: { value: images[0]!, inspectBlocks: blocks },
		};
	}

	if (images.length > 0) {
		return {
			ok: true,
			result: {
				value: { text: inspectText, images },
				...(inspectText ? { inspectText } : {}),
				inspectBlocks: blocks,
			},
		};
	}

	return {
		ok: true,
		result: {
			value: inspectText,
			inspectText,
		},
	};
}

/**
 * Format a `VmRunOutcome` into a Pi `AgentToolResult` (text + image blocks).
 */
export function formatOutcomeToAgentToolResult(
	outcome: VmRunOutcome,
	options: { includeBindings?: boolean; emptyText?: string } = {},
): AgentToolResult<Record<string, unknown>> {
	const header =
		outcome.status === "completed"
			? `Script completed (${outcome.durationMs}ms)`
			: outcome.status === "yielded"
				? `Script running (${outcome.durationMs}ms). cell_id: ${outcome.cellId}. Call wait once near expected completion. Do not loop short waits or run a shell sleep.`
				: `Script failed (${outcome.durationMs}ms)`;
	const content: Array<TextContent | ImageContent> = [{ type: "text", text: header }];
	const textLines: string[] = [];
	const consoleLines: string[] = [];

	const flushText = () => {
		if (textLines.length === 0) return;
		const text = textLines.join("\n");
		const last = content.at(-1);
		if (last?.type === "text") last.text += `\n${text}`;
		else content.push({ type: "text", text });
		textLines.length = 0;
	};

	for (const item of outcome.output) {
		if (item.type === "text") {
			textLines.push(item.text);
		} else if (item.type === "console") {
			consoleLines.push(item.text);
		} else if (item.type === "image") {
			flushText();
			content.push({ type: "image", data: item.data, mimeType: item.mimeType });
		}
	}

	if (outcome.status === "completed") {
		if (outcome.value !== undefined) {
			const rendered = renderReturnValue(outcome.value);
			if (rendered !== undefined) textLines.push(rendered);
		}
		if (consoleLines.length > 0) {
			textLines.push(`<console_output>\n${consoleLines.join("\n")}\n</console_output>`);
		}
		if (outcome.outputTruncated) {
			textLines.push(OUTPUT_TRUNCATED_NOTE);
		}
		if (options.includeBindings && outcome.bindings.length > 0) {
			const summary = outcome.bindings.map((b) => `${b.name}: ${b.summary}`).join(", ");
			textLines.push(`[bindings: ${summary}]`);
		}
		if (textLines.length === 0 && options.emptyText && content.length === 1) textLines.push(options.emptyText);
		flushText();
		return {
			content,
			details: {
				status: "completed",
				durationMs: outcome.durationMs,
				outputTruncated: outcome.outputTruncated,
				bindings: outcome.bindings,
			},
		};
	}

	if (outcome.status === "yielded") {
		if (consoleLines.length > 0) {
			textLines.push(`<console_output>\n${consoleLines.join("\n")}\n</console_output>`);
		}
		if (outcome.outputTruncated) {
			textLines.push(OUTPUT_TRUNCATED_NOTE);
		}
		flushText();
		return {
			content,
			details: {
				status: "yielded",
				cellId: outcome.cellId,
				durationMs: outcome.durationMs,
				outputTruncated: outcome.outputTruncated,
			},
		};
	}

	// Failed
	if (consoleLines.length > 0) {
		textLines.push(`<console_output>\n${consoleLines.join("\n")}\n</console_output>`);
	}
	if (outcome.outputTruncated) {
		textLines.push(OUTPUT_TRUNCATED_NOTE);
	}
	const resetNote = outcome.stateReset ? " (VM state was reset)" : "";
	const head = textPrefix(outcome.error, MAX_ERROR_CHARS);
	const omitted = outcome.error.length - head.length;
	const error = omitted > 0 ? `${head}… [error truncated, ${omitted} chars omitted]` : head;
	textLines.push(`Script error (${outcome.kind})${resetNote}: ${error}`);
	flushText();
	return {
		content,
		details: {
			status: "failed",
			kind: outcome.kind,
			stateReset: outcome.stateReset,
			durationMs: outcome.durationMs,
			outputTruncated: outcome.outputTruncated,
		},
	};
}
