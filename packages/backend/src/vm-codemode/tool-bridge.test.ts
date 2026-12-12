import type { AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { extractToolResult, formatOutcomeToAgentToolResult } from "./tool-bridge.ts";
import type { VmRunOutcome } from "./types.ts";

describe("extractToolResult", () => {
	const image1 = { type: "image", data: "YQ==", mimeType: "image/png" } as const;
	const image2 = { type: "image", data: "Yg==", mimeType: "image/png" } as const;
	const textA = { type: "text", text: "A" } as const;
	const textB = { type: "text", text: "B" } as const;
	const textC = { type: "text", text: "C" } as const;
	const blocks = [textA, image1, textB, image2, textC];
	const merged = "A\nB\nC";
	function extract(
		content: AgentToolCallOutcome["result"]["content"],
		structuredContent?: AgentToolCallOutcome["result"]["structuredContent"],
		isError = false,
	) {
		return extractToolResult({
			toolCall: { type: "toolCall", id: "call", name: "read", arguments: {} },
			result: { content, structuredContent, details: undefined },
			isError,
		});
	}

	it.each([undefined, { field: "value" }, false])(
		"keeps block order with structuredContent %j",
		(structuredContent) => {
			expect(extract(blocks, structuredContent)).toEqual({
				ok: true,
				result: {
					value: structuredContent ?? { text: merged, images: [image1, image2] },
					inspectText: merged,
					inspectBlocks: blocks,
				},
			});
		},
	);

	it("keeps the single image value and skips empty text blocks in inspection", () => {
		expect(extract([{ type: "text", text: "" }, image1])).toEqual({
			ok: true,
			result: { value: image1, inspectBlocks: [image1] },
		});
	});

	it("keeps text-only and error results unchanged", () => {
		expect(extract([textA, textB])).toEqual({ ok: true, result: { value: "A\nB", inspectText: "A\nB" } });
		expect(extract(blocks, { field: "value" }, true)).toEqual({ ok: false, error: merged });
		expect(extract([image1], undefined, true)).toEqual({ ok: false, error: "Tool call failed" });
	});
});

describe("formatOutcomeToAgentToolResult", () => {
	const truncationNote =
		"[output truncated: the output budget was reached here. Tool calls in this script already ran; do not re-run side-effecting calls just to see the missing output. Emit less, or re-run read-only code.]";
	const output: VmRunOutcome["output"] = [
		{ type: "text", text: "A" },
		{ type: "image", data: "abc", mimeType: "image/png" },
		{ type: "text", text: "B" },
		{ type: "console", text: "log" },
	];
	it.each([
		{ status: "completed", bindings: [], value: "return" },
		{ status: "yielded", cellId: "cell" },
		{ status: "failed", kind: "exception", error: "oops", stateReset: false },
	] as const)("preserves mixed output order for $status", (specific) => {
		const outcome = { ...specific, output, outputTruncated: true, durationMs: 1 } as VmRunOutcome;
		const blocks = formatOutcomeToAgentToolResult(outcome).content;
		expect(blocks[0]).toMatchObject({
			type: "text",
			text: expect.stringMatching(/^Script (completed|running|failed).*\nA$/),
		});
		expect(blocks[1]).toEqual({ type: "image", data: "abc", mimeType: "image/png" });
		expect(blocks[2]).toMatchObject({ type: "text", text: expect.stringMatching(/^B\n[\s\S]*<console_output>/) });
		expect(blocks[2]).toMatchObject({ type: "text", text: expect.stringContaining(truncationNote) });
	});

	it.each([
		["a".repeat(8_000), "a".repeat(8_000), ""],
		[`${"a".repeat(7_999)}🙂!`, "a".repeat(7_999), "… [error truncated, 3 chars omitted]"],
	])("caps long script errors independently of truncated output", (error, head, suffix) => {
		const result = formatOutcomeToAgentToolResult({
			status: "failed",
			kind: "exception",
			error,
			stateReset: false,
			output: [],
			outputTruncated: true,
			bindings: [],
			durationMs: 1,
		});
		expect(result.content).toEqual([
			{
				type: "text",
				text: `Script failed (1ms)\n${truncationNote}\nScript error (exception): ${head}${suffix}`,
			},
		]);
	});

	it("uses emptyText for an empty completed result", () => {
		const result = formatOutcomeToAgentToolResult(
			{ status: "completed", output: [], outputTruncated: false, bindings: [], durationMs: 1 },
			{ emptyText: "empty" },
		);
		expect(result.content).toEqual([{ type: "text", text: "Script completed (1ms)\nempty" }]);
	});

	it("includes anti-polling guidance on yielded outcomes", () => {
		const result = formatOutcomeToAgentToolResult({
			status: "yielded",
			cellId: "cell_1_abc",
			output: [],
			outputTruncated: false,
			durationMs: 42,
		});
		expect(result.content).toEqual([
			{
				type: "text",
				text: "Script running (42ms). cell_id: cell_1_abc. Call wait once near expected completion. Do not loop short waits or run a shell sleep.",
			},
		]);
	});
});
