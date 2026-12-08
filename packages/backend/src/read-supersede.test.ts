import type { ContextEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { createReadSupersedeExtension, pruneSupersededReadResults } from "./read-supersede.ts";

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
		const pruned = pruneSupersededReadResults(messages).messages;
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
		expect(pruneSupersededReadResults(messages).messages).toBeUndefined();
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
		const pruned = pruneSupersededReadResults(messages).messages;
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
		expect(pruneSupersededReadResults(messages).messages).toBeUndefined();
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
		(pruneSupersededReadResults(messages, { cwd: "/repo" }).messages![1] as { content: { text: string }[] }).content[0]
			?.text,
	).toContain("Superseded");
});

describe("cache-aware pruning", () => {
	const messages = [
		assistantRead("a", "a.ts"),
		readResult("a", "old"),
		assistantRead("b", "a.ts"),
		readResult("b", "new"),
	];
	it("defers large suffixes, prunes small suffixes and flushes when idle", () => {
		const timed = messages.map((message) => (message.role === "assistant" ? { ...message, timestamp: 100 } : message));
		const options = { now: 200, estimate: () => 10, suffixTokenLimit: 10 };
		expect(pruneSupersededReadResults(timed, options).messages).toBeUndefined();
		expect(pruneSupersededReadResults(timed, { ...options, suffixTokenLimit: 20 }).newlyPruned).toEqual(["a"]);
		expect(pruneSupersededReadResults(timed, { ...options, now: 100_000, idleFlushMs: 1000 }).newlyPruned).toEqual([
			"a",
		]);
	});
	it("keeps a previously pruned result sticky when no later read remains", () => {
		const result = pruneSupersededReadResults(messages.slice(0, 2), { pruned: new Set(["a"]) });
		expect((result.messages![1] as { content: { text: string }[] }).content[0]?.text).toContain("Superseded");
		expect(result.newlyPruned).toEqual([]);
	});
});

it("rebuilds persisted pruning on session start and tree changes and flushes new IDs", () => {
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const entries: unknown[] = [];
	const appended: unknown[] = [];
	const pi = {
		on: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
		appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
	} as unknown as ExtensionAPI;
	createReadSupersedeExtension()(pi);
	const ctx = { cwd: "/repo", sessionManager: { getBranch: () => entries } };
	const messages = [
		assistantRead("a", "a.ts"),
		readResult("a", "old"),
		assistantRead("b", "a.ts"),
		readResult("b", "new"),
	];
	handlers.get("session_start")?.({}, ctx);
	handlers.get("context")?.({ messages }, ctx);
	expect(appended).toEqual([]);
	handlers.get("turn_end")?.();
	expect(appended).toEqual([{ type: "argon.read_supersede", data: { toolCallIds: ["a"] } }]);
	entries.push(
		{ type: "custom", customType: "argon.read_supersede", data: { toolCallIds: ["b"] } },
		{ type: "custom", customType: "argon.read_supersede", data: { toolCallIds: [3] } },
	);
	handlers.get("session_tree")?.({}, ctx);
	const result = handlers.get("context")?.({ messages: messages.slice(2) }, ctx) as {
		messages: { content: { text: string }[] }[];
	};
	expect(result.messages[1]?.content[0]?.text).toContain("Superseded");
});
