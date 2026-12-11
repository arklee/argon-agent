import type { SessionTreeNode as PiSessionTreeNode, SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { projectSessionTree } from "../src/session-tree.ts";

function makeNode(entry: SessionEntry, children: PiSessionTreeNode[] = [], label?: string): PiSessionTreeNode {
	return { entry, children, ...(label ? { label } : {}) };
}

function userEntry(id: string, parentId: string | null, text: string, timestamp: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: { role: "user", content: text, timestamp: Date.parse(timestamp) },
	} as SessionEntry;
}

function assistantEntry(
	id: string,
	parentId: string | null,
	text: string,
	timestamp: string,
	options?: {
		toolCalls?: { id: string; name: string }[];
		totalTokens?: number;
		stopReason?: string;
	},
): SessionEntry {
	const content: unknown[] = [];
	if (text) content.push({ type: "text", text });
	for (const tc of options?.toolCalls ?? []) {
		content.push({ type: "toolCall", id: tc.id, name: tc.name, arguments: {} });
	}
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: {
			role: "assistant",
			provider: "openai",
			model: "gpt-test",
			stopReason: options?.stopReason ?? (options?.toolCalls?.length ? "toolUse" : "stop"),
			content,
			usage:
				options?.totalTokens !== undefined
					? {
							input: Math.floor(options.totalTokens * 0.7),
							output: Math.ceil(options.totalTokens * 0.3),
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: options.totalTokens,
							cost: { total: 0.01 },
						}
					: undefined,
			timestamp: Date.parse(timestamp),
		},
	} as SessionEntry;
}

function toolResultEntry(
	id: string,
	parentId: string | null,
	toolName: string,
	output: string,
	timestamp: string,
): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp,
		message: {
			role: "toolResult",
			toolCallId: `tc-${id}`,
			toolName,
			content: [{ type: "text", text: output }],
			isError: false,
			timestamp: Date.parse(timestamp),
		},
	} as SessionEntry;
}

describe("projectSessionTree", () => {
	it("projects assistant and tool result inspection fields", () => {
		const timestamp = "2026-01-01T00:00:02Z";
		const assistant = {
			...assistantEntry("a", null, "", timestamp),
			message: {
				role: "assistant",
				timestamp: Date.parse(timestamp) - 150,
				stopReason: "toolUse",
				content: [
					{ type: "thinking", thinking: "Plan" },
					{ type: "thinking", thinking: "secret", redacted: true },
					{ type: "toolCall", id: "tc", name: "read", arguments: { path: "a.ts" }, namespace: "files" },
					{ type: "toolCall", id: "bad", name: "read", argumentsError: "Invalid JSON" },
				],
			},
		} as SessionEntry;
		const result = {
			...toolResultEntry("r", "a", "read", "ok", timestamp),
			message: {
				role: "toolResult",
				toolCallId: "tc",
				toolName: "read",
				durationMs: 25,
				content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
				details: { image: `data:image/png;base64,${"A".repeat(2048)}`, note: "kept", apiKey: "secret" },
				nestedCalls: {
					calls: [
						{ id: "n1", name: "ls", arguments: { path: "." }, status: "ok", durationMs: 0 },
						{ id: "n2", name: "read", argsBytes: 20000, status: "error", error: "failed" },
					],
				},
			},
		} as unknown as SessionEntry;
		const steps = projectSessionTree([makeNode(assistant, [makeNode(result)])], "r", "s").nodes[0]!.steps;
		expect(steps[0]).toMatchObject({
			thinking: "Plan\n\n[redacted]",
			stopReason: "toolUse",
			durationMs: 150,
			toolNames: ["read", "read"],
			toolCallCount: 2,
			toolCalls: [
				{ id: "tc", name: "read", argsJson: JSON.stringify({ path: "a.ts" }, null, 2), namespace: "files" },
				{ id: "bad", name: "read", argsJson: "{}", argsError: "Invalid JSON" },
			],
		});
		expect(steps[1]).toMatchObject({
			toolCallId: "tc",
			durationMs: 25,
			imageCount: 1,
			nestedCalls: [
				{ id: "n1", name: "ls", argsJson: JSON.stringify({ path: "." }, null, 2), status: "ok", durationMs: 0 },
				{ id: "n2", name: "read", argsBytes: 20000, status: "error", error: "failed" },
			],
		});
		expect(steps[1]?.detailsJson).toContain("[binary/image omitted:");
		expect(steps[1]?.detailsJson).toContain('"note": "kept"');
		expect(steps[1]?.detailsJson).toContain('"apiKey": "[REDACTED]"');
		expect(steps[1]?.detailsJson).not.toContain("secret");
		expect(steps[1]?.detailsJson).not.toContain("AAAA");
		expect(steps[1]?.nestedCalls?.[1]).not.toHaveProperty("argsJson");
	});

	it("folds linear user -> assistant/toolResult chains into single Turn nodes", () => {
		const tree = [
			makeNode(userEntry("u1", null, "Inspect repo", "2026-01-01T00:00:01Z"), [
				makeNode(
					assistantEntry("a1", "u1", "", "2026-01-01T00:00:02Z", {
						toolCalls: [{ id: "t1", name: "read" }],
						totalTokens: 100,
					}),
					[
						makeNode(toolResultEntry("tr1", "a1", "read", "file contents", "2026-01-01T00:00:03Z"), [
							makeNode(
								assistantEntry("a2", "tr1", "Here is what I found.", "2026-01-01T00:00:04Z", {
									totalTokens: 150,
								}),
								[
									makeNode(userEntry("u2", "a2", "Thanks!", "2026-01-01T00:00:05Z"), [
										makeNode(assistantEntry("a3", "u2", "You're welcome.", "2026-01-01T00:00:06Z")),
									]),
								],
							),
						]),
					],
				),
			]),
		];

		const projected = projectSessionTree(tree, "a3", "s1");
		expect(projected.rootIds).toEqual(["u1"]);
		expect(projected.branchCount).toBe(1);
		expect(projected.nodes).toHaveLength(2);

		const turn1 = projected.nodes[0]!;
		expect(turn1.id).toBe("u1");
		expect(turn1.kind).toBe("turn");
		expect(turn1.entryIds).toEqual(["u1", "a1", "tr1", "a2"]);
		expect(turn1.headEntryId).toBe("u1");
		expect(turn1.tailEntryId).toBe("a2");
		expect(turn1.userEntryId).toBe("u1");
		expect(turn1.llmCallCount).toBe(2);
		expect(turn1.toolCallCount).toBe(1);
		expect(turn1.totalUsage?.totalTokens).toBe(250);
		expect(turn1.steps.map((s) => s.kind)).toEqual(["user", "llm_call", "tool_result", "llm_call"]);
		expect(turn1.isOnActivePath).toBe(true);
		expect(turn1.isActiveLeaf).toBe(false);

		const turn2 = projected.nodes[1]!;
		expect(turn2.id).toBe("u2");
		expect(turn2.parentId).toBe("u1");
		expect(turn2.isOnActivePath).toBe(true);
		expect(turn2.isActiveLeaf).toBe(true);
	});

	it("splits at mid-turn fork points so every branch point stays visible", () => {
		const tree = [
			makeNode(userEntry("u1", null, "Fix bug", "2026-01-01T00:00:01Z"), [
				makeNode(
					assistantEntry("a1", "u1", "Checking...", "2026-01-01T00:00:02Z", {
						toolCalls: [{ id: "t1", name: "grep" }],
					}),
					[
						makeNode(toolResultEntry("tr1", "a1", "grep", "match A", "2026-01-01T00:00:03Z"), [
							makeNode(assistantEntry("a2-a", "tr1", "Approach A", "2026-01-01T00:00:04Z")),
							makeNode(assistantEntry("a2-b", "tr1", "Approach B", "2026-01-01T00:00:05Z")),
						]),
					],
				),
			]),
		];

		const projected = projectSessionTree(tree, "a2-b", "s1");
		expect(projected.branchCount).toBe(2);
		expect(projected.nodes).toHaveLength(3);

		const head = projected.nodes.find((n) => n.id === "u1")!;
		expect(head.entryIds).toEqual(["u1", "a1", "tr1"]);
		expect(head.childIds).toEqual(["a2-a", "a2-b"]);
		expect(head.isOnActivePath).toBe(true);

		const branchA = projected.nodes.find((n) => n.id === "a2-a")!;
		expect(branchA.isOnActivePath).toBe(false);
		expect(branchA.isActiveLeaf).toBe(false);

		const branchB = projected.nodes.find((n) => n.id === "a2-b")!;
		expect(branchB.isOnActivePath).toBe(true);
		expect(branchB.isActiveLeaf).toBe(true);
	});

	it("keeps compaction and branch_summary as standalone milestone nodes", () => {
		const tree = [
			makeNode(userEntry("u1", null, "First", "2026-01-01T00:00:01Z"), [
				makeNode(assistantEntry("a1", "u1", "Done", "2026-01-01T00:00:02Z"), [
					makeNode(
						{
							type: "compaction",
							id: "c1",
							parentId: "a1",
							timestamp: "2026-01-01T00:00:03Z",
							summary: "Compacted earlier messages",
							firstKeptEntryId: "a1",
							tokensBefore: 50000,
						} as SessionEntry,
						[
							makeNode(
								{
									type: "branch_summary",
									id: "bs1",
									parentId: "c1",
									timestamp: "2026-01-01T00:00:04Z",
									fromId: "x1",
									summary: "Tried SQLite branch",
								} as SessionEntry,
								[makeNode(userEntry("u2", "bs1", "Continue", "2026-01-01T00:00:05Z"))],
							),
						],
					),
				]),
			]),
		];

		const projected = projectSessionTree(tree, "u2", "s1");
		expect(projected.nodes.map((n) => [n.id, n.kind])).toEqual([
			["u1", "turn"],
			["c1", "compaction"],
			["bs1", "branch_summary"],
			["u2", "turn"],
		]);
	});

	it("skips metadata entries without breaking links or active leaf tracking", () => {
		const meta: SessionEntry = {
			type: "model_change",
			id: "m1",
			parentId: "a1",
			timestamp: "2026-01-01T00:00:03Z",
			provider: "openai",
			modelId: "gpt-5",
		};
		const customMeta: SessionEntry = {
			type: "custom",
			id: "cu1",
			parentId: "m1",
			timestamp: "2026-01-01T00:00:04Z",
			customType: "argon.permission_mode",
			data: { mode: "ask" },
		};
		const tree = [
			makeNode(userEntry("u1", null, "Start", "2026-01-01T00:00:01Z"), [
				makeNode(assistantEntry("a1", "u1", "Reply", "2026-01-01T00:00:02Z"), [makeNode(meta, [makeNode(customMeta)])]),
			]),
		];

		const projected = projectSessionTree(tree, "cu1", "s1");
		expect(projected.nodes).toHaveLength(1);
		expect(projected.nodes[0]!.id).toBe("u1");
		expect(projected.nodes[0]!.isOnActivePath).toBe(true);
		expect(projected.nodes[0]!.isActiveLeaf).toBe(true);
	});

	it("preserves labels and splits turns when a mid-turn entry is labeled", () => {
		const tree = [
			makeNode(
				userEntry("u1", null, "Start", "2026-01-01T00:00:01Z"),
				[makeNode(assistantEntry("a1", "u1", "Checkpoint", "2026-01-01T00:00:02Z"), [], "checkpoint-1")],
				"root-label",
			),
		];

		const projected = projectSessionTree(tree, "a1", "s1");
		expect(projected.nodes).toHaveLength(2);
		expect(projected.nodes[0]!.label).toBe("root-label");
		expect(projected.nodes[1]!.id).toBe("a1");
		expect(projected.nodes[1]!.label).toBe("checkpoint-1");
	});
});
