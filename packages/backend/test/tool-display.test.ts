import { describe, expect, it } from "vitest";
import { describeToolCall } from "../src/tool-display.ts";

describe("describeToolCall", () => {
	it("describes Agent calls without changing legacy subagent displays", () => {
		expect(describeToolCall("Agent", { subagent_type: "Explore", description: "Trace request flow" })).toEqual({
			kind: "agent",
			title: "Agent",
			agent: "Explore",
			description: "Trace request flow",
			summary: "Trace request flow",
		});
	});
	it.each(["bash", "powershell", "exec_command"])("describes %s with the first command line", (name) => {
		const command = "pwd\r\nls";
		expect(
			describeToolCall(name, { [name === "exec_command" ? "cmd" : "command"]: command, timeout: 10, cwd: "/ignored" }),
		).toStrictEqual({
			kind: "shell",
			title: name,
			command,
			summary: "pwd",
		});
	});

	it.each([
		[{}, "src/a.ts"],
		[{ offset: 10, limit: 51 }, "src/a.ts:10-60"],
		[{ offset: 10 }, "src/a.ts:10-"],
		[{ limit: 5 }, "src/a.ts:1-5"],
		[{ limit: -1 }, "src/a.ts (offset 1, limit -1)"],
	])("describes read with range arguments %o", (range, summary) => {
		expect(describeToolCall("read", { path: "src/a.ts", ...range })).toStrictEqual({
			kind: "file_read",
			title: "read",
			path: "src/a.ts",
			...range,
			summary,
		});
	});

	it("describes edit as an update and leaves the write operation unset", () => {
		const path = "src/a.ts";
		expect(describeToolCall("edit", { path, edits: [{ oldText: "old", newText: "new" }] })).toStrictEqual({
			kind: "file_change",
			title: "edit",
			files: [{ path, op: "update" }],
			summary: path,
		});
		expect(describeToolCall("write", { path, content: "new" })).toStrictEqual({
			kind: "file_change",
			title: "write",
			files: [{ path }],
			summary: path,
		});
	});

	it("describes content and file searches", () => {
		expect(describeToolCall("grep", { pattern: "name", path: "src", glob: "*.ts", literal: true })).toStrictEqual({
			kind: "search",
			title: "grep",
			mode: "content",
			pattern: "name",
			path: "src",
			summary: "name in src",
		});
		expect(describeToolCall("find", { pattern: "*.ts" })).toStrictEqual({
			kind: "search",
			title: "find",
			mode: "files",
			pattern: "*.ts",
			summary: "*.ts",
		});
	});

	it.each([
		[{}, "."],
		[{ path: "src", limit: 5 }, "src"],
	])("describes directory listings with args %o", (args, path) => {
		expect(describeToolCall("ls", args)).toStrictEqual({
			kind: "search",
			title: "ls",
			mode: "list",
			path,
			summary: path,
		});
	});

	it("keeps the full codemode script and skips blank and options lines in the summary", () => {
		const code = '\r\n  // @options: {"timeout_ms": 1000}\r\n\r\n  const n = 1;\r\nconsole.log(n);';
		expect(describeToolCall("codemode", { code })).toStrictEqual({
			kind: "script",
			title: "codemode",
			language: "javascript",
			source: code,
			summary: "const n = 1;",
		});
	});

	it.each([
		["extension-tool", { option: true }, '{"option":true}'],
		["extension-tool", {}, ""],
		["read", "src/a.ts", '"src/a.ts"'],
		["ls", [], "[]"],
		["ls", null, "null"],
		["bash", {}, ""],
		["powershell", { command: 42 }, '{"command":42}'],
		["read", { offset: 10 }, '{"offset":10}'],
		["edit", { edits: [] }, '{"edits":[]}'],
		["write", { content: "text" }, '{"content":"text"}'],
		["grep", { path: "src" }, '{"path":"src"}'],
		["find", {}, ""],
		["codemode", { code: "" }, '{"code":""}'],
		["codemode", { code: " " }, '{"code":" "}'],
	])("describes %s with args %o as generic", (name, args, summary) => {
		expect(describeToolCall(name, args)).toStrictEqual({ kind: "generic", title: name, summary });
	});

	it("truncates compact JSON and handles unserializable arguments", () => {
		const value = "x".repeat(120);
		expect(describeToolCall("custom", { value }).summary).toBe(`{"value":"${"x".repeat(110)}`);
		const circular: { self?: unknown } = {};
		circular.self = circular;
		expect(describeToolCall("custom", circular)).toStrictEqual({ kind: "generic", title: "custom", summary: "" });
	});
});

it("describes every patch path and move destination", () => {
	expect(
		describeToolCall("apply_patch", {
			input:
				"*** Begin Patch\n*** Add File: src/a.ts\n+new\n*** Update File: b\n*** Move to: c\n@@\n-old\n+new\n*** Delete File: d\n*** End Patch",
		}),
	).toEqual({
		kind: "file_change",
		title: "apply_patch",
		summary: "src/a.ts +2",
		files: [
			{ path: "src/a.ts", op: "add" },
			{ path: "b", op: "move", movePath: "c" },
			{ path: "d", op: "delete" },
		],
	});
	expect(describeToolCall("apply_patch", { input: "invalid" })).toEqual({
		kind: "file_change",
		title: "apply_patch",
		files: [],
		summary: "",
	});
});

it("summarizes image generation with a truncated first prompt line", () => {
	for (const prompt of ["A cat\r\nIn watercolor", "x".repeat(130), ""]) {
		expect(describeToolCall("codex_imagegen", { prompt, path: "out.png" })).toEqual({
			kind: "generic",
			title: "codex_imagegen",
			summary: prompt.split("\r\n")[0]!.slice(0, 120),
		});
	}
});

it("summarizes web_search and url_context calls", () => {
	expect(describeToolCall("web_search", { query: "argon docs" })).toEqual({
		kind: "generic",
		title: "web_search",
		summary: "argon docs",
	});
	expect(
		describeToolCall("web_search", { query: "argon docs", urls: ["https://a.example", "https://b.example"] }),
	).toEqual({
		kind: "generic",
		title: "web_search",
		summary: "argon docs (+2 URLs)",
	});
	expect(describeToolCall("url_context", { query: "summarize", urls: ["https://a.example"] })).toEqual({
		kind: "generic",
		title: "url_context",
		summary: "summarize",
	});
});

it("links an Agent result to its record", async () => {
	const { agentDisplayFromResult } = await import("../src/tool-display.ts");
	expect(
		agentDisplayFromResult(
			"Agent",
			{ subagent_type: "Explore", description: "Trace flow" },
			{ details: { subagentId: "abc123" } },
		),
	).toMatchObject({ kind: "agent", subagentId: "abc123", agent: "Explore", description: "Trace flow" });
});
