import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { pruneSupersededReadResults } from "./read-supersede.ts";

type AgentMessage = ContextEvent["messages"][number];

function assistantRead(id: string, path: string, offset?: number, limit?: number): AgentMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name: "read", arguments: { path, offset, limit } }],
	} as unknown as AgentMessage;
}

function readResult(toolCallId: string, text: string, opts?: { isError?: boolean; truncated?: boolean }): AgentMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "read",
		content: [{ type: "text", text }],
		isError: opts?.isError ?? false,
		details: opts?.truncated ? { truncation: { truncated: true } } : undefined,
	} as unknown as AgentMessage;
}

describe("pruneSupersededReadResults", () => {
	it("supersedes earlier partial and full reads when a later complete read exists", () => {
		const messages = [
			assistantRead("c1", "./a.ts", 1, 20),
			readResult("c1", "part 1"),
			assistantRead("c2", "a.ts"),
			readResult("c2", "old full"),
			assistantRead("c3", "a.ts"),
			readResult("c3", "new full"),
		];
		const pruned = pruneSupersededReadResults(messages);
		expect(pruned).toBeDefined();
		expect((pruned![1] as { content: { text: string }[] }).content[0]?.text).toBe(
			"[Superseded by a later read of ./a.ts]",
		);
		expect((pruned![3] as { content: { text: string }[] }).content[0]?.text).toBe(
			"[Superseded by a later read of a.ts]",
		);
		expect((pruned![5] as { content: { text: string }[] }).content[0]?.text).toBe("new full");
		// Original array is not mutated.
		expect((messages[1] as { content: { text: string }[] }).content[0]?.text).toBe("part 1");
	});

	it("does not supersede different ranges when the later read was truncated", () => {
		const messages = [
			assistantRead("c1", "a.ts", 1, 20),
			readResult("c1", "part 1"),
			assistantRead("c2", "a.ts"),
			readResult("c2", "truncated full", { truncated: true }),
		];
		expect(pruneSupersededReadResults(messages)).toBeUndefined();
	});

	it("supersedes identical partial ranges while keeping distinct ranges", () => {
		const messages = [
			assistantRead("c1", "a.ts", 10, 20),
			readResult("c1", "old slice"),
			assistantRead("c2", "a.ts", 50, 20),
			readResult("c2", "other slice"),
			assistantRead("c3", "a.ts", 10, 20),
			readResult("c3", "new slice"),
		];
		const pruned = pruneSupersededReadResults(messages);
		expect(pruned).toBeDefined();
		expect((pruned![1] as { content: { text: string }[] }).content[0]?.text).toBe(
			"[Superseded by a later read of a.ts]",
		);
		expect((pruned![3] as { content: { text: string }[] }).content[0]?.text).toBe("other slice");
		expect((pruned![5] as { content: { text: string }[] }).content[0]?.text).toBe("new slice");
	});

	it("ignores error read results", () => {
		const messages = [
			assistantRead("c1", "a.ts"),
			readResult("c1", "ok"),
			assistantRead("c2", "a.ts"),
			readResult("c2", "ENOENT", { isError: true }),
		];
		expect(pruneSupersededReadResults(messages)).toBeUndefined();
	});
});

it("compares absolute and relative paths using the session cwd", () => {
	const messages = [
		assistantRead("first", "/repo/a"),
		readResult("first", "old"),
		assistantRead("second", "@a"),
		readResult("second", "new"),
	];
	expect(
		(pruneSupersededReadResults(messages, "/repo")![1] as { content: { text: string }[] }).content[0]?.text,
	).toContain("Superseded");
});
