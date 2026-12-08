import type { AgentToolCallOutcome, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { VmRunOutcome, VmToolResult } from "./types.ts";

/**
 * Convert a Pi `AgentToolCallOutcome` into a `VmToolResult` with structured value
 * and optional `inspectText` for direct inspection.
 */
export function extractToolResult(
	outcome: AgentToolCallOutcome,
): { ok: true; result: VmToolResult } | { ok: false; error: string } {
	const textParts: string[] = [];
	const images: Array<{ type: "image"; data: string; mimeType: string }> = [];

	for (const block of outcome.result.content ?? []) {
		if (block.type === "text") {
			textParts.push(block.text);
		} else if (block.type === "image") {
			images.push({ type: "image", data: block.data, mimeType: block.mimeType });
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
			},
		};
	}

	if (images.length === 1 && !inspectText) {
		return {
			ok: true,
			result: { value: images[0]! },
		};
	}

	if (images.length > 0) {
		return {
			ok: true,
			result: {
				value: { text: inspectText, images },
				...(inspectText ? { inspectText } : {}),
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
	const content: Array<TextContent | ImageContent> = [];
	const textLines: string[] = [];
	const consoleLines: string[] = [];

	for (const item of outcome.output) {
		if (item.type === "text") {
			textLines.push(item.text);
		} else if (item.type === "console") {
			consoleLines.push(item.text);
		} else if (item.type === "image") {
			if (textLines.length > 0) {
				content.push({ type: "text", text: textLines.join("\n") });
				textLines.length = 0;
			}
			content.push({ type: "image", data: item.data, mimeType: item.mimeType });
		}
	}

	if (outcome.status === "completed") {
		if (outcome.value !== undefined) {
			const rendered = typeof outcome.value === "string" ? outcome.value : JSON.stringify(outcome.value, null, 2);
			if (rendered !== undefined) textLines.push(rendered);
		}
		if (consoleLines.length > 0) {
			textLines.push(`<console_output>\n${consoleLines.join("\n")}\n</console_output>`);
		}
		if (outcome.outputTruncated) {
			textLines.push("[output truncated due to output budget]");
		}
		if (options.includeBindings && outcome.bindings.length > 0) {
			const summary = outcome.bindings.map((b) => `${b.name}: ${b.summary}`).join(", ");
			textLines.push(`[bindings: ${summary}]`);
		}
		const header = `Script completed (${outcome.durationMs}ms)`;
		const body = textLines.join("\n");
		content.unshift({
			type: "text",
			text: body ? `${header}\n${body}` : options.emptyText ? `${header}\n${options.emptyText}` : header,
		});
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
			textLines.push("[output truncated due to output budget]");
		}
		const header = `Script running (${outcome.durationMs}ms). cell_id: ${outcome.cellId}`;
		const body = textLines.join("\n");
		content.unshift({ type: "text", text: body ? `${header}\n${body}` : header });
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
		textLines.push("[output truncated due to output budget]");
	}
	const resetNote = outcome.stateReset ? " (VM state was reset)" : "";
	textLines.push(`Script error (${outcome.kind})${resetNote}: ${outcome.error}`);
	content.unshift({
		type: "text",
		text: `Script failed (${outcome.durationMs}ms)\n${textLines.join("\n")}`,
	});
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
