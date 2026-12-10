import type { SessionEntry, SessionTreeNode } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { projectTrajectory, trajectoryItemDetail } from "../src/trajectory.ts";

const time = (n: number) => new Date(1700000000000 + n * 1000).toISOString();
function entry(id: string, parentId: string | null, n: number, value: object): SessionEntry {
	return { id, parentId, timestamp: time(n), ...value } as SessionEntry;
}
const user = (id: string, parent: string | null, n: number, content = id) =>
	entry(id, parent, n, { type: "message", message: { role: "user", content, timestamp: Date.parse(time(n)) } });
const assistant = (id: string, parent: string, n: number, content: object[] = [{ type: "text", text: id }]) =>
	entry(id, parent, n, {
		type: "message",
		message: {
			role: "assistant",
			provider: "p",
			model: "m",
			content,
			timestamp: Date.parse(time(n)) - 500,
			stopReason: "stop",
		},
	});
const result = (id: string, parent: string, n: number) =>
	entry(id, parent, n, {
		type: "message",
		message: {
			role: "toolResult",
			toolCallId: "call",
			content: [{ type: "text", text: "result\nmore" }],
			durationMs: 200,
			isError: false,
		},
	});
const node = (e: SessionEntry, children: SessionTreeNode[] = [], label?: string): SessionTreeNode => ({
	entry: e,
	children,
	...(label ? { label } : {}),
});
const call = { type: "toolCall", id: "call", name: "read", arguments: { path: "file" } };
const project = (tree: SessionTreeNode[], leaf: string, opts: Partial<Parameters<typeof projectTrajectory>[2]> = {}) =>
	projectTrajectory(tree, leaf, { sessionId: "s", running: false, ...opts });

describe("trajectory", () => {
	it("folds requests and tool results and exposes details", () => {
		const u = user("u", null, 1),
			a = assistant("a", "u", 2, [{ type: "thinking", thinking: "plan" }, { type: "text", text: "hello" }, call]),
			r = result("r", "a", 3);
		const snapshot = project([node(u, [node(a, [node(r, [], "bookmark")])])], "r");
		expect(snapshot.totals).toMatchObject({ turns: 1, requests: 1, toolCalls: 1 });
		expect(snapshot.items[0]).toMatchObject({
			opener: { kind: "user" },
			children: [
				{
					type: "request",
					records: [
						{ kind: "thinking" },
						{ kind: "text" },
						{
							kind: "tool",
							argsPreview: "file",
							status: "ok",
							resultPreview: "result",
							resultEntryId: "r",
							label: "bookmark",
						},
					],
				},
			],
		});
		expect(trajectoryItemDetail([u, a, r], "r")).toMatchObject({
			entryId: "a",
			kind: "request",
			blocks: [{ type: "thinking" }, { type: "text" }, { type: "tool", status: "ok", resultText: "result\nmore" }],
		});
		expect(trajectoryItemDetail([u], "u")).toMatchObject({ kind: "user", text: "u" });
	});
	it("opens notice turns without XML and keeps other custom messages as records", () => {
		const u = user("u", null, 1);
		const notice = entry("n", "u", 2, {
			type: "custom_message",
			customType: "notice",
			display: true,
			content: "<report>secret</report>",
			details: { subagent: { event: "results", subagentIds: ["x"] } },
		});
		const a = assistant("a", "n", 3);
		const custom = entry("c", "a", 4, { type: "custom_message", customType: "info", display: true, content: "info" });
		const u2 = user("u2", "c", 5);
		const s = project([node(u, [node(notice, [node(a, [node(custom, [node(u2)])])])])], "u2");
		expect(s.items[1]).toMatchObject({
			opener: { kind: "notice", preview: "x", subagent: { subagentIds: ["x"] } },
			children: [{ type: "request" }, { type: "record", record: { kind: "custom", preview: "info" } }],
		});
	});
	it("places forks on user and tool result and selects inactive leaves", () => {
		const u = user("u", null, 1),
			a = assistant("a", "u", 2, [call]),
			r = result("r", "a", 3),
			a1 = assistant("a1", "r", 4),
			a2 = assistant("a2", "r", 5),
			other = user("other", "u", 6);
		const tree = [node(u, [node(a, [node(r, [node(a1), node(a2)])]), node(other)])];
		const s = project(tree, "a1", { leafId: "a2" });
		expect(s).toMatchObject({ isActiveBranch: false, branchCount: 3 });
		expect(s.items[0]).toMatchObject({
			opener: { fork: { atEntryId: "u", branches: [{ leafId: "other", turnCount: 1 }] } },
		});
		const turn = s.items[0];
		if (turn?.type !== "turn") throw new Error("Expected turn");
		expect(turn.children[0]).toMatchObject({
			records: [{ fork: { atEntryId: "r", branches: [{ leafId: "a1", turnCount: 1 }] } }],
		});
	});
	it("chooses detail results from the selected branch, with active and latest fallbacks", () => {
		const u = user("u", null, 1),
			a = assistant("a", "u", 2, [call]);
		const r1 = result("r1", "a", 3);
		const r2 = entry("r2", "a", 4, {
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "call",
				content: [{ type: "text", text: "second" }],
				durationMs: 12,
				isError: true,
			},
		});
		const other = user("other", "u", 5);
		const entries = [u, a, r1, r2, other];
		const detail = (leafId?: string, activeLeafId: string | null = "r1") =>
			trajectoryItemDetail(entries, "a", { leafId, activeLeafId });
		expect(detail("r1")).toMatchObject({
			blocks: [{ status: "ok", resultText: "result\nmore", resultEntryId: "r1", durationMs: 200 }],
		});
		expect(detail("r2")).toMatchObject({
			blocks: [{ status: "error", resultText: "second", resultEntryId: "r2", durationMs: 12 }],
		});
		expect(detail()).toMatchObject({ blocks: [{ resultEntryId: "r1" }] });
		expect(detail("other")).toMatchObject({ blocks: [{ resultEntryId: "r1" }] });
		expect(detail("other", "other")).toMatchObject({ blocks: [{ resultEntryId: "r2" }] });
	});

	it("retains the original turn index after a mid-turn entry and handles an empty tail", () => {
		const u = user("u", null, 1),
			a = assistant("a", "u", 2, [call]),
			r = result("r", "a", 3),
			a2 = assistant("a2", "r", 4);
		const tree = [node(u, [node(a, [node(r, [node(a2)])])])];
		expect(project(tree, "a2", { afterEntryId: "a" })).toMatchObject({
			items: [{ index: 1, opener: { kind: "none" }, children: [{ entryId: "a2" }] }],
			totals: { turns: 1, requests: 2 },
		});
		expect(project(tree, "a2", { afterEntryId: "r" })).toMatchObject({
			items: [{ index: 1, opener: { kind: "none" } }],
		});
		expect(project(tree, "a2", { tailItems: 0 }).items).toEqual([]);
	});
	it("handles milestones, partial results and running calls", () => {
		const u = user("u", null, 1),
			a = assistant("a", "u", 2, [call]),
			c = entry("c", "a", 3, { type: "compaction", summary: "summary", tokensBefore: 123, firstKeptEntryId: "a" }),
			u2 = user("u2", "c", 4),
			a2 = assistant("a2", "u2", 5, [call]);
		const tree = [node(u, [node(a, [node(c, [node(u2, [node(a2)])])])])];
		const full = project(tree, "a2", { running: true });
		expect(full.items[1]).toMatchObject({ type: "compaction", tokensBefore: 123 });
		expect(full.items[0]).toMatchObject({ children: [{ records: [{ status: "unfinished" }] }] });
		expect(full.items[2]).toMatchObject({ children: [{ records: [{ status: "running" }] }] });
		const partial = project(tree, "a2", { afterEntryId: "c", tailItems: 1 });
		expect(partial).toMatchObject({ partial: true, totals: { turns: 2, requests: 2 }, items: [{ index: 2 }] });
	});
	it("handles a long session without overflowing the stack", () => {
		// A long session is one deep chain; recursive walks overflow at a few thousand entries.
		const turns = 5000;
		const root: SessionTreeNode[] = [];
		let parent: SessionTreeNode | undefined;
		let leaf = "";
		for (let i = 0; i < turns * 2; i++) {
			const id = `e${i}`;
			const e = i % 2 === 0 ? user(id, parent?.entry.id ?? null, i) : assistant(id, parent!.entry.id, i);
			const n = node(e);
			(parent ? parent.children : root).push(n);
			parent = n;
			leaf = id;
		}
		const snapshot = project(root, leaf);
		expect(snapshot.totals.turns).toBe(turns);
		expect(snapshot.branchCount).toBe(1);
		expect(project(root, leaf, { tailItems: 2 }).items).toHaveLength(2);
	});
});
