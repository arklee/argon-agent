import type { SessionTreeStep } from "@argon/shared";
import { describe, expect, it } from "vitest";
import { buildTurnTimeline, findToolCall, summarizeToolArgs } from "./tree-steps";

const user: SessionTreeStep = { entryId: "u", kind: "user", timestamp: 1, preview: "hi" };
const llm1: SessionTreeStep = {
	entryId: "a1",
	kind: "llm_call",
	timestamp: 2,
	preview: "",
	toolCalls: [
		{ id: "c1", name: "read", argsJson: '{\n  "path": "a.ts"\n}' },
		{ id: "c2", name: "bash", argsJson: '{\n  "command": "ls"\n}' },
	],
};
const r1: SessionTreeStep = { entryId: "t1", kind: "tool_result", timestamp: 3, preview: "x", toolCallId: "c1" };
const r2: SessionTreeStep = { entryId: "t2", kind: "tool_result", timestamp: 4, preview: "y", toolCallId: "c2" };
const orphan: SessionTreeStep = { entryId: "t3", kind: "tool_result", timestamp: 5, preview: "z" };
const llm2: SessionTreeStep = { entryId: "a2", kind: "llm_call", timestamp: 6, preview: "done" };

describe("buildTurnTimeline", () => {
	it("nests results under the call that issued them", () => {
		const items = buildTurnTimeline([user, llm1, r1, r2, orphan, llm2]);
		expect(items.map((i) => (i.type === "llm" ? `llm:${i.step.entryId}` : i.step.entryId))).toEqual([
			"u",
			"llm:a1",
			"t3",
			"llm:a2",
		]);
		const first = items[1];
		expect(first?.type === "llm" && first.calls.map((c) => c.result?.entryId)).toEqual(["t1", "t2"]);
	});

	it("keeps calls without a result", () => {
		const items = buildTurnTimeline([llm1]);
		expect(items[0]?.type === "llm" && items[0].calls.every((c) => !c.result)).toBe(true);
	});
});

describe("findToolCall", () => {
	it("finds by call id or by result entry id", () => {
		const steps = [user, llm1, r1, r2];
		expect(findToolCall(steps, { toolCallId: "c2" })?.result?.entryId).toBe("t2");
		expect(findToolCall(steps, { resultEntryId: "t1" })?.call.name).toBe("read");
		expect(findToolCall(steps, { resultEntryId: "u" })).toBeUndefined();
	});
});

describe("summarizeToolArgs", () => {
	it("prefers the first string value", () => {
		expect(summarizeToolArgs('{"path":"a.ts","limit":3}')).toBe("a.ts");
		expect(summarizeToolArgs('{"n":1}')).toBe('{"n":1}');
		expect(summarizeToolArgs("{}")).toBe("");
		expect(summarizeToolArgs('{"broken')).toBe('{"broken');
	});
});
