import { describe, expect, it } from "vitest";
import { formatOutcomeToAgentToolResult } from "./tool-bridge.ts";
import type { VmRunOutcome } from "./types.ts";

describe("formatOutcomeToAgentToolResult", () => {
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
	});

	it("uses emptyText for an empty completed result", () => {
		const result = formatOutcomeToAgentToolResult(
			{ status: "completed", output: [], outputTruncated: false, bindings: [], durationMs: 1 },
			{ emptyText: "empty" },
		);
		expect(result.content).toEqual([{ type: "text", text: "Script completed (1ms)\nempty" }]);
	});
});
