import { describe, expect, it } from "vitest";
import { buildSegments, categoryOf, summarizeCalls, thoughtTitle, turnCalls, turnChanges, turnDiffFor } from "./build";
import type { AssistantItem, CallRef, Tools, Turn } from "./types";

const assistant = (id: string, blocks: AssistantItem["blocks"], extra: Partial<AssistantItem> = {}): AssistantItem => ({
	kind: "assistant",
	id,
	blocks,
	streaming: false,
	timestamp: 10,
	...extra,
});
const text = (text: string) => ({ type: "text" as const, text });
const thought = (text: string, redacted?: boolean) => ({
	type: "thinking" as const,
	text,
	...(redacted ? { redacted } : {}),
});
const call = (id: string, name = "read", args: unknown = {}) => ({
	type: "toolCall" as const,
	toolCallId: id,
	name,
	args,
});
const build = (
	items: AssistantItem[],
	tools: Tools = {},
	running = false,
	pinned: (c: CallRef) => boolean = () => false,
) => buildSegments(items, tools, { running, isPinned: pinned });
const turnFrom = (items: AssistantItem[], tools: Tools = {}, running = false): Turn =>
	build(items, tools, running).find((s) => s.type === "turn")!.turn;

describe("buildSegments", () => {
	it.each([
		{ name: "text separates groups", blocks: [thought("reason"), text("first"), call("a"), text("last")], groups: 2 },
		{
			name: "invisible blocks are skipped",
			blocks: [thought(" "), thought("hidden", true), text(" "), thought("visible")],
			groups: 1,
		},
	])("$name", ({ blocks, groups }) => {
		const turn = turnFrom([assistant("a", blocks)]);
		expect(turn.entries.filter((e) => e.type === "group")).toHaveLength(groups);
	});

	it("keeps thoughts and calls across assistant items and does not split on category", () => {
		const turn = turnFrom([
			assistant("a", [thought("h"), call("1")]),
			assistant("b", [call("2", "bash"), text("answer")]),
		]);
		expect(turn.entries.map((e) => e.type)).toEqual(["group", "reply"]);
		expect(turn.entries[0]?.type === "group" ? turn.entries[0].group.steps : []).toHaveLength(3);
	});

	it("expands nested codemode calls before script lines with recursive counts", () => {
		const tools: Tools = {
			root: {
				toolCallId: "root",
				name: "codemode",
				args: {},
				status: "done",
				display: { kind: "script", title: "script", language: "js", source: "" },
			},
			"root/1": { toolCallId: "root/1", parentToolCallId: "root", name: "read", args: {}, status: "done" },
			"root/2": {
				toolCallId: "root/2",
				parentToolCallId: "root",
				name: "codemode",
				args: {},
				status: "done",
				display: { kind: "script", title: "script", language: "js", source: "" },
			},
			"root/2/1": { toolCallId: "root/2/1", parentToolCallId: "root/2", name: "grep", args: {}, status: "done" },
		};
		const group = turnFrom([assistant("a", [call("root", "codemode")])], tools).entries[0]!;
		expect(group.type).toBe("group");
		if (group.type === "group") expect(group.group.steps.map((s) => s.type)).toEqual(["call", "call", "script"]);
		if (group.type === "group")
			expect(group.group.steps.filter((s) => s.type === "script").map((s) => s.count)).toEqual([2]);
	});

	it.each([
		{ status: "done" as const, expected: ["call"] },
		{ status: "error" as const, expected: ["call", "script"] },
		{ status: "blocked" as const, expected: ["call", "script"] },
	])("handles single-child script line when status is $status", ({ status, expected }) => {
		const tools: Tools = {
			root: {
				toolCallId: "root",
				name: "run_code",
				args: {},
				status,
				display: { kind: "script", title: "script", language: "ts", source: "" },
			},
			"root/1": { toolCallId: "root/1", parentToolCallId: "root", name: "bash", args: {}, status: "done" },
		};
		const group = turnFrom([assistant("a", [call("root", "run_code")])], tools).entries[0]!;
		expect(group.type).toBe("group");
		if (group.type === "group") expect(group.group.steps.map((s) => s.type)).toEqual(expected);
	});

	it("retains the script wait after its first child completes", () => {
		const tools: Tools = {
			root: {
				toolCallId: "root",
				name: "run_code",
				args: {},
				status: "running",
				waitingNamespaces: ["mcp__slow"],
				display: { kind: "script", title: "script", language: "ts", source: "" },
			},
			child: { toolCallId: "child", parentToolCallId: "root", name: "read", args: {}, status: "done" },
		};
		const group = turnFrom([assistant("a", [call("root", "run_code")])], tools, true).entries[0];
		expect(group?.type === "group" && group.group.steps.map((s) => s.type)).toEqual(["call", "script"]);
	});

	it("counts a pinned call inside codemode in the script line that follows it", () => {
		const script = { kind: "script" as const, title: "script", language: "js", source: "" };
		const tools: Tools = {
			root: { toolCallId: "root", name: "codemode", args: {}, status: "done", display: script },
			"root/1": { toolCallId: "root/1", parentToolCallId: "root", name: "read", args: {}, status: "done" },
			"root/2": { toolCallId: "root/2", parentToolCallId: "root", name: "imagegen", args: {}, status: "done" },
			"root/3": { toolCallId: "root/3", parentToolCallId: "root", name: "read", args: {}, status: "done" },
		};
		const turn = build([assistant("a", [call("root", "codemode")])], tools, false, (c) => c.name === "imagegen").find(
			(s) => s.type === "turn",
		)!.turn;
		expect(turn.entries.map((e) => e.type)).toEqual(["group", "pinned", "group"]);
		const tail = turn.entries[2];
		expect(tail?.type === "group" ? tail.group.steps.map((s) => (s.type === "script" ? s.count : s.type)) : []).toEqual(
			["call", 3],
		);
	});

	it("keeps a group's key when a codemode script's calls arrive", () => {
		const script = { kind: "script" as const, title: "script", language: "js", source: "" };
		const before: Tools = {
			root: { toolCallId: "root", name: "codemode", args: {}, status: "running", display: script },
		};
		const after: Tools = {
			...before,
			"root/1": { toolCallId: "root/1", parentToolCallId: "root", name: "read", args: {}, status: "running" },
		};
		const items = [assistant("a", [text("intro"), call("root", "codemode")])];
		const keyOf = (tools: Tools) =>
			turnFrom(items, tools, true).entries.flatMap((e) => (e.type === "group" ? [e.group.key] : []));
		expect(keyOf(before)).toEqual(["a:1"]);
		expect(keyOf(after)).toEqual(["a:1"]);
	});

	it("gives distinct keys to groups a pinned call cuts from one block", () => {
		const script = { kind: "script" as const, title: "script", language: "js", source: "" };
		const tools: Tools = {
			root: { toolCallId: "root", name: "codemode", args: {}, status: "done", display: script },
			"root/1": { toolCallId: "root/1", parentToolCallId: "root", name: "read", args: {}, status: "done" },
			"root/2": { toolCallId: "root/2", parentToolCallId: "root", name: "imagegen", args: {}, status: "done" },
			"root/3": { toolCallId: "root/3", parentToolCallId: "root", name: "read", args: {}, status: "done" },
		};
		const turn = build(
			[assistant("a", [thought("t"), call("root", "codemode")])],
			tools,
			false,
			(c) => c.name === "imagegen",
		).find((s) => s.type === "turn")!.turn;
		expect(turn.entries.flatMap((e) => (e.type === "group" ? [e.group.key] : []))).toEqual(["a:0", "a:1"]);
	});

	it("handles script without children as a call and pinned calls split groups", () => {
		const turn = build(
			[assistant("a", [call("x"), call("p", "imagegen"), call("y")])],
			{},
			false,
			(c) => c.name === "imagegen",
		).find((s) => s.type === "turn")!.turn;
		expect(turn.entries.map((e) => e.type)).toEqual(["group", "pinned", "group"]);
	});

	it.each([
		{ stopReason: undefined, errorMessage: undefined, running: true, status: "running" },
		{ stopReason: "stop", errorMessage: undefined, running: false, status: "done" },
		{ stopReason: "error", errorMessage: "oops", running: false, status: "failed" },
		{ stopReason: "aborted", errorMessage: undefined, running: false, status: "stopped" },
	])("computes status and reply finality ($status)", ({ stopReason, errorMessage, running, status }) => {
		const turn = turnFrom(
			[assistant("a", [text("before"), call("c"), text("after")], { stopReason, errorMessage })],
			{},
			running,
		);
		expect(turn.status).toBe(status);
		expect(turn.entries.filter((e) => e.type === "reply").map((e) => e.type === "reply" && e.final)).toEqual([
			false,
			status === "done",
		]);
	});

	it("marks only the last group live, summarizes failures, and chooses active calls", () => {
		const tools: Tools = {
			a: { toolCallId: "a", name: "read", args: {}, status: "pending" },
			b: { toolCallId: "b", name: "bash", args: {}, status: "running" },
		};
		const turn = turnFrom([assistant("a", [call("a"), text("split"), call("b")])], tools, true);
		const groups = turn.entries.filter((e) => e.type === "group");
		expect(groups.map((e) => e.type === "group" && e.group.live)).toEqual([false, true]);
		if (groups[1]?.type === "group")
			expect(groups[1].group.summary.active).toMatchObject({ type: "call", call: { toolCallId: "b" } });
	});

	it.each([
		{ text: "\n**Heading**\n", expected: "Heading" },
		{ text: "**one**\n**two**", expected: "two" },
		{ text: "none", expected: undefined },
	])("extracts thought title", ({ text: value, expected }) => expect(thoughtTitle(value)).toBe(expected));

	it("ranks stable summary ties and counts file changes", () => {
		const display = (kind: "file_change" | "generic", title: string): CallRef["display"] =>
			kind === "file_change" ? { kind, title, files: [{ path: "a" }, { path: "b" }] } : { kind, title };
		const calls: CallRef[] = [
			{ toolCallId: "1", name: "edit", args: {}, display: display("file_change", "edit") },
			{ toolCallId: "2", name: "x", args: {}, display: display("generic", "x") },
			{ toolCallId: "3", name: "y", args: {}, display: display("generic", "y") },
		];
		expect(summarizeCalls(calls).map((x) => [x.category, x.count])).toEqual([
			["edit", 2],
			["other", 1],
			["other", 1],
		]);
		expect(categoryOf(calls[0]!.display)).toBe("edit");
	});

	it("collects nested diffs in call order", () => {
		const tools: Tools = {
			a: {
				toolCallId: "a",
				name: "codemode",
				args: {},
				status: "done",
				display: { kind: "script", title: "s", language: "js", source: "" },
				diffs: [{ path: "x", diff: "+a" }],
			},
			"a/1": {
				toolCallId: "a/1",
				parentToolCallId: "a",
				name: "edit",
				args: {},
				status: "done",
				diffs: [
					{ path: "x", diff: "+b" },
					{ path: "y", diff: "+y" },
				],
			},
		};
		const turn = turnFrom([assistant("a", [call("a", "codemode")])], tools);
		expect(turnChanges(turn, tools)).toEqual([
			{ path: "x", diff: "+b\n+a" },
			{ path: "y", diff: "+y" },
		]);
		expect(turnCalls(turn).map((c) => c.toolCallId)).toEqual(["a/1"]);
	});

	describe("net turn diff", () => {
		const edit = (id: string, diffs: { path: string; diff: string }[]): Tools[string] => ({
			toolCallId: id,
			name: "edit",
			args: {},
			status: "done",
			diffs,
		});
		const tools: Tools = {
			e1: edit("e1", [{ path: "x", diff: "+1 a" }]),
			e2: edit("e2", [{ path: "x", diff: "-1 a\n+1 b" }]),
			e3: edit("e3", [{ path: "y", diff: "+1 y" }]),
		};
		const turn = turnFrom([assistant("a", [call("e1", "edit"), call("e2", "edit"), call("e3", "edit")])], tools);

		it("uses the net diff that covers every call with a diff", () => {
			const net = { id: "n", toolCallIds: ["e1", "e2", "e3"], files: [{ path: "x", diff: "+1 b" }, { path: "y" }] };
			expect(turnDiffFor(turn, tools, { n: net })).toBe(net);
			// A file it could not diff falls back to the calls' own diffs; a change undone later is absent.
			expect(turnChanges(turn, tools, net)).toEqual([
				{ path: "x", diff: "+1 b" },
				{ path: "y", diff: "+1 y" },
			]);
		});

		it("ignores net diffs that miss a call or reach outside the turn", () => {
			expect(turnDiffFor(turn, tools, { n: { id: "n", toolCallIds: ["e1", "e2"], files: [] } })).toBeUndefined();
			expect(
				turnDiffFor(turn, tools, { n: { id: "n", toolCallIds: ["e1", "e2", "e3", "other"], files: [] } }),
			).toBeUndefined();
			expect(turnDiffFor(turn, tools, undefined)).toBeUndefined();
			expect(turnChanges(turn, tools).map((c) => c.diff)).toEqual(["+1 a\n-1 a\n+1 b", "+1 y"]);
		});
	});
});
