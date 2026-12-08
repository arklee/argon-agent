import type { AssistantBlock, ToolCallState, TranscriptItem } from "@argon/shared";
import { describe, expect, it } from "vitest";
import {
	buildTurn,
	defaultFold,
	defaultOpen,
	flattenCalls,
	hasActiveTail,
	summarize,
	type TranscriptRow,
	transcriptRows,
	turnChanges,
	turnTiming,
} from "./turns";

type Assistant = Extract<TranscriptItem, { kind: "assistant" }>;

const call = (id: string, kind: "file_read" | "shell" | "script" = "file_read"): AssistantBlock => ({
	type: "toolCall",
	toolCallId: id,
	name: kind,
	args: {},
	display:
		kind === "file_read"
			? { kind, title: "read", path: `${id}.ts` }
			: kind === "shell"
				? { kind, title: "bash", command: "ls" }
				: { kind, title: "code", language: "js", source: "" },
});
const text = (value: string): AssistantBlock => ({ type: "text", text: value });
const assistant = (id: string, blocks: AssistantBlock[], extra: Partial<Assistant> = {}): Assistant => ({
	kind: "assistant",
	id,
	blocks,
	streaming: false,
	timestamp: 1000,
	...extra,
});
const user: TranscriptItem = { kind: "user", id: "u", text: "hi", imageCount: 0, timestamp: 0 };

describe("buildTurn", () => {
	it("folds every thought and call between two texts into one run", () => {
		const think = (value: string): AssistantBlock => ({ type: "thinking", text: value });
		const turn = buildTurn(
			[assistant("a1", [call("1"), think("next"), call("2"), think("done?"), text("Answer")])],
			undefined,
			false,
		);
		expect(turn.process.map((s) => s.type)).toEqual(["tools"]);
		const tools = turn.process[0];
		if (tools?.type !== "tools") throw new Error();
		expect(tools.calls.map((c) => c.toolCallId)).toEqual(["1", "2"]);
		expect(tools.steps.map((s) => s.type)).toEqual(["call", "thinking", "call", "thinking"]);
		expect(turn.answer?.blocks).toHaveLength(1);
	});

	it("keeps a thought alone when no call joins it, and a thought before a call in its run", () => {
		const think = (value: string): AssistantBlock => ({ type: "thinking", text: value });
		const turn = buildTurn(
			[assistant("a1", [think("plan"), text("Let me look"), think("which file"), call("1"), text("Answer")])],
			undefined,
			false,
		);
		expect(turn.process.map((s) => s.type)).toEqual(["thinking", "text", "tools"]);
		const tools = turn.process[2];
		if (tools?.type !== "tools") throw new Error();
		expect(tools.steps.map((s) => s.type)).toEqual(["thinking", "call"]);
	});

	it("keeps a trailing thought in the run while the turn runs", () => {
		const think = (value: string): AssistantBlock => ({ type: "thinking", text: value });
		const turn = buildTurn([assistant("a1", [call("1"), call("2"), think("next")])], undefined, true);
		expect(turn.process.map((s) => s.type)).toEqual(["tools"]);
		const tools = turn.process[0];
		if (tools?.type !== "tools") throw new Error();
		expect(tools.steps.map((s) => s.type)).toEqual(["call", "call", "thinking"]);
	});

	it("splits the trailing text into the answer and groups consecutive calls", () => {
		const turn = buildTurn(
			[assistant("a1", [text("Looking"), call("1"), call("2")]), assistant("a2", [call("3"), text("Done")])],
			undefined,
			false,
		);
		expect(turn.answer?.blocks).toEqual([text("Done")]);
		expect(turn.process.map((s) => s.type)).toEqual(["text", "tools"]);
		const tools = turn.process[1];
		expect(tools?.type === "tools" && tools.calls.map((c) => c.toolCallId)).toEqual(["1", "2", "3"]);
	});

	it("has no answer while the last item ends with a call, and stays open", () => {
		const turn = buildTurn([assistant("a1", [text("Checking"), call("1")])], undefined, true);
		expect(turn.answer).toBeUndefined();
		expect(defaultOpen(turn)).toBe(true);
		expect(defaultFold(turn)).toBe("open");
	});

	it("keeps commentary after a call open while the turn runs, folds once it ends", () => {
		const items = [assistant("a1", [call("1"), text("Now the tests")])];
		const live = buildTurn(items, undefined, true);
		expect(live.answer).toBeDefined();
		expect(defaultFold(live)).toBe("open");
		const done = buildTurn(items, undefined, false);
		expect(defaultFold(done)).toBe("closed");
	});

	it("a finished turn without an answer stays inline", () => {
		const turn = buildTurn([assistant("a1", [call("1")])], undefined, false);
		expect(defaultOpen(turn)).toBe(true);
		expect(defaultFold(turn)).toBe("inline");
	});

	it("does not wrap a lone finished thought in a second fold header", () => {
		const thought: AssistantBlock = { type: "thinking", text: "hmm" };
		const rows = transcriptRows([user, assistant("a1", [thought, text("Done")])], false, () => "closed");
		expect(rows.map((r) => (r.kind === "segment" ? `seg:${r.segment.type}` : r.kind))).toEqual([
			"item",
			"seg:thinking",
			"answer",
		]);
	});

	it("keeps the fold header as a collapse toggle when a folded turn is opened by the user", () => {
		const items = [user, assistant("a1", [text("Step 1"), call("1"), text("Done")])];
		const closed = transcriptRows(items, false, () => "closed");
		expect(closed.map((r) => r.kind)).toEqual(["item", "turnHeader", "answer"]);

		const opened = transcriptRows(items, false, () => "open");
		expect(opened.map((r) => r.kind)).toEqual(["item", "turnHeader", "answer"]);
		const header = opened[1];
		expect(header?.kind === "turnHeader" && [header.open, header.group.map((s) => s.type)]).toEqual([
			true,
			["text", "tools"],
		]);

		const inline = transcriptRows(items, true, () => "inline");
		expect(inline.map((r) => (r.kind === "segment" ? `seg:${r.segment.type}` : r.kind))).toEqual([
			"item",
			"seg:text",
			"seg:tools",
			"answer",
		]);
	});

	it("splits the process at texts into separate folds", () => {
		const thought: AssistantBlock = { type: "thinking", text: "hmm" };
		const items = [
			user,
			assistant("a1", [thought, text("First"), call("1"), call("2"), text("Then"), call("3"), text("Done")]),
		];
		const rows = transcriptRows(items, false, () => "closed", true);
		expect(rows.map((r) => (r.kind === "segment" ? `seg:${r.segment.type}` : r.kind))).toEqual([
			"item",
			// A lone finished thought shows as its own (folding) block.
			"seg:thinking",
			"seg:text",
			"turnHeader",
			"seg:text",
			"turnHeader",
			"answer",
		]);
		const headers = rows.filter((r) => r.kind === "turnHeader");
		expect(headers.map((r) => r.kind === "turnHeader" && [r.first, r.group.length])).toEqual([
			[true, 1],
			[false, 1],
		]);
	});

	it("only the last split fold is live while the turn runs", () => {
		const rows = transcriptRows(
			[user, assistant("a1", [call("1"), text("Next"), call("2")], { streaming: true })],
			true,
			() => "closed",
			true,
		);
		expect(rows.flatMap((r) => (r.kind === "turnHeader" ? [r.live] : []))).toEqual([false, true]);
	});

	it("a running turn gets no answer row until the answer shows something", () => {
		const empty = transcriptRows([user, assistant("a1", [], { streaming: true })], true, () => "inline");
		expect(empty.map((r) => r.kind)).toEqual(["item"]);
		const failed = transcriptRows(
			[user, assistant("a1", [], { errorMessage: "boom", stopReason: "error" })],
			true,
			() => "inline",
		);
		expect(failed.map((r) => r.kind)).toEqual(["item", "answer"]);
	});

	it("the last split fold stays live while a text after it streams", () => {
		const rows = transcriptRows(
			[user, assistant("a1", [call("1"), text("Next"), call("2"), text("Done")], { streaming: true })],
			true,
			() => "closed",
			true,
		);
		expect(rows.flatMap((r) => (r.kind === "turnHeader" ? [r.live] : []))).toEqual([false, true]);
	});

	it("a plain reply has no process rows", () => {
		const rows = transcriptRows([user, assistant("a1", [text("Hello")])], false, () => "closed");
		expect(rows.map((r) => r.kind)).toEqual(["item", "answer"]);
	});

	it("artifacts remain outside a closed process fold for historical and live turns", () => {
		for (const running of [false, true]) {
			const rows = transcriptRows(
				[user, assistant("a1", [call("1"), text("Done")])],
				running,
				() => "closed",
				false,
				() => true,
			);
			expect(rows.map((row) => row.kind)).toEqual(["item", "turnHeader", "artifacts", "answer"]);
		}
	});

	it("split folds keep each group's artifacts right below that group", () => {
		const rows = transcriptRows(
			[user, assistant("a1", [call("1"), text("Next"), call("2"), text("Done")])],
			false,
			() => "closed",
			true,
			(segments) => segments.some((s) => s.type === "tools" && s.calls.some((c) => c.toolCallId === "1")),
		);
		expect(rows.map((row) => row.kind)).toEqual(["item", "turnHeader", "artifacts", "segment", "turnHeader", "answer"]);
	});
});

describe("summaries", () => {
	it("counts a script's nested calls and separates directory listings from content searches", () => {
		const tools: Record<string, ToolCallState> = {
			s: { toolCallId: "s", name: "code", args: {}, status: "done" },
			"s/1": {
				toolCallId: "s/1",
				name: "read",
				args: {},
				status: "done",
				parentToolCallId: "s",
				display: { kind: "file_read", title: "read", path: "a" },
			},
			"s/2": {
				toolCallId: "s/2",
				name: "bash",
				args: {},
				status: "done",
				parentToolCallId: "s",
				display: { kind: "shell", title: "bash", command: "ls" },
			},
			"s/3": {
				toolCallId: "s/3",
				name: "ls",
				args: {},
				status: "done",
				parentToolCallId: "s",
				display: { kind: "search", title: "ls", mode: "list", path: "src" },
			},
		};
		const script = call("s", "script");
		if (script.type !== "toolCall") throw new Error();
		expect(summarize(flattenCalls([script], tools))).toEqual([
			{ category: "read", title: undefined, count: 1 },
			{ category: "command", title: undefined, count: 1 },
			{ category: "list", title: undefined, count: 1 },
		]);
	});

	it("collects finished diffs and timing", () => {
		const turn = buildTurn(
			[
				assistant("a1", [call("1")], { usage: usage(100), generationMs: 2000, completedAt: 4000 }),
				assistant("a2", [text("ok")], { usage: usage(50), generationMs: 1000, completedAt: 9000 }),
			],
			{ kind: "user", id: "u", text: "", imageCount: 0, timestamp: 1000 },
			false,
		);
		const tools: Record<string, ToolCallState> = {
			"1": { toolCallId: "1", name: "edit", args: {}, status: "done", diffs: [{ path: "a.ts", diff: "+1 x" }] },
		};
		expect(turnChanges(turn, tools)).toEqual([{ path: "a.ts", diff: "+1 x" }]);
		expect(turnTiming(turn)).toEqual({ startedAt: 1000, endedAt: 9000, tokensPerSecond: 50 });
	});
});

describe("hasActiveTail", () => {
	const turn = buildTurn([assistant("a1", [{ type: "thinking", text: "hmm" }], { streaming: true })], undefined, true);

	it("returns true for a streaming thinking segment", () => {
		expect(
			hasActiveTail(
				[
					{
						kind: "segment",
						key: "seg-1",
						turn,
						segment: { type: "thinking", key: "k", text: "hmm", streaming: true },
					},
				],
				{},
			),
		).toBe(true);
	});

	it("returns false for a finished thinking segment", () => {
		expect(
			hasActiveTail(
				[
					{
						kind: "segment",
						key: "seg-1",
						turn,
						segment: { type: "thinking", key: "k", text: "hmm", streaming: false },
					},
				],
				{},
			),
		).toBe(false);
	});

	it("returns true for a tools segment with running, pending, or preparing calls", () => {
		const c1 = call("1");
		const c2 = call("2");
		if (c1.type !== "toolCall" || c2.type !== "toolCall") throw new Error();
		const row: TranscriptRow = {
			kind: "segment",
			key: "seg-t",
			turn,
			segment: {
				type: "tools",
				key: "k",
				calls: [c1, c2],
				steps: [
					{ type: "call", call: c1 },
					{ type: "call", call: c2 },
				],
			},
		};

		expect(hasActiveTail([row], {})).toBe(true);
		expect(
			hasActiveTail([row], {
				"1": { toolCallId: "1", name: "read", args: {}, status: "done" },
				"2": { toolCallId: "2", name: "read", args: {}, status: "pending" },
			}),
		).toBe(true);
		expect(
			hasActiveTail([row], {
				"1": { toolCallId: "1", name: "read", args: {}, status: "done" },
				"2": { toolCallId: "2", name: "read", args: {}, status: "running" },
			}),
		).toBe(true);
	});

	it("returns false when all calls in the last tools segment are done or error", () => {
		const c1 = call("1");
		const c2 = call("2");
		if (c1.type !== "toolCall" || c2.type !== "toolCall") throw new Error();
		const row: TranscriptRow = {
			kind: "segment",
			key: "seg-t",
			turn,
			segment: {
				type: "tools",
				key: "k",
				calls: [c1, c2],
				steps: [
					{ type: "call", call: c1 },
					{ type: "call", call: c2 },
				],
			},
		};

		expect(
			hasActiveTail([row], {
				"1": { toolCallId: "1", name: "read", args: {}, status: "done" },
				"2": { toolCallId: "2", name: "read", args: {}, status: "error" },
			}),
		).toBe(false);
	});

	it("returns false for non-segment rows or empty rows", () => {
		expect(hasActiveTail([], {})).toBe(false);
		expect(hasActiveTail([{ kind: "answer", key: "ans-1", turn }], {})).toBe(false);
		expect(
			hasActiveTail(
				[{ kind: "item", key: "item-u", item: { kind: "user", id: "u", text: "hi", imageCount: 0, timestamp: 1 } }],
				{},
			),
		).toBe(false);
		expect(
			hasActiveTail(
				[{ kind: "turnHeader", key: "h", turn, groupId: "g", group: [], first: true, live: true, open: true }],
				{},
			),
		).toBe(false);
	});
});

function usage(output: number) {
	return { input: 0, output, cacheRead: 0, cacheWrite: 0, totalTokens: output, costTotal: 0 };
}
