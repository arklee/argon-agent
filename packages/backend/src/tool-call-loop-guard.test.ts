import type { TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { ToolCallLoopGuard } from "./tool-call-loop-guard.ts";

type Assistant = Extract<TurnEndEvent["message"], { role: "assistant" }>;
function turn(guard: ToolCallLoopGuard, args: Record<string, unknown> = {}, text = "", name = "read", missing = false) {
	const message = {
		role: "assistant",
		content: [
			{ type: "text", text },
			{ type: "toolCall", id: "id", name, arguments: args },
		],
	} as Assistant;
	const results = [
		{
			role: "toolResult",
			toolCallId: "id",
			toolName: name,
			isError: missing,
			content: [{ type: "text", text: missing ? `Tool ${name} not found` : "ok" }],
		},
	] as TurnEndEvent["toolResults"];
	return guard.recordTurn(message, results);
}
describe("ToolCallLoopGuard", () => {
	it("detects five identical calls", () => {
		const guard = new ToolCallLoopGuard();
		for (let i = 0; i < 4; i++) expect(turn(guard)).toBeNull();
		expect(turn(guard)?.count).toBe(5);
	});
	it("preserves paths and pagination", () => {
		for (const key of ["path", "offset"]) {
			const guard = new ToolCallLoopGuard();
			for (let i = 0; i < 6; i++) expect(turn(guard, { [key]: key === "path" ? `file${i}.ts` : i }, "same")).toBeNull();
		}
	});
	it("normalizes digits only with repeated assistant text", () => {
		const guard = new ToolCallLoopGuard();
		for (let i = 0; i < 4; i++) expect(turn(guard, { query: `item ${i}` }, "same")).toBeNull();
		expect(turn(guard, { query: "item 4" }, "same")?.count).toBe(5);
		const other = new ToolCallLoopGuard();
		for (let i = 0; i < 6; i++) expect(turn(other, { query: `item ${i}` }, `text ${i}`)).toBeNull();
	});
	it("resets for no tools and exempt turns", () => {
		const guard = new ToolCallLoopGuard({ exemptTools: ["wait"] });
		for (let i = 0; i < 4; i++) turn(guard);
		guard.recordTurn({ role: "assistant", content: [] } as unknown as Assistant, []);
		expect(turn(guard)).toBeNull();
		for (let i = 0; i < 3; i++) turn(guard);
		turn(guard, {}, "", "wait");
		expect(turn(guard)).toBeNull();
	});
	it("prioritizes unresolved calls even when names differ", () => {
		const guard = new ToolCallLoopGuard();
		for (let i = 0; i < 4; i++) expect(turn(guard, {}, "", `missing${i}`, true)).toBeNull();
		expect(turn(guard, {}, "", "missing4", true)?.kind).toBe("unresolved_tool_call");
	});
});
