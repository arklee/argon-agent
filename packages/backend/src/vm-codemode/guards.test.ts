import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createBuiltinExtensions } from "../builtin-extensions.ts";
import { ArgonSettingsStore } from "../settings.ts";
import { activeVmEntryTools, isVmEntryTool } from "./active.ts";
import { createVmCallGuardExtension } from "./call-guard.ts";
import { createVmPromptGuardExtension } from "./prompt-guard.ts";

function api(active: string[], source = "builtin", path = "builtin:vm-codemode"): ExtensionAPI {
	return {
		getActiveTools: () => active,
		getAllTools: () => active.map((name) => ({ name, sourceInfo: { source, path } })),
		on: vi.fn(),
	} as unknown as ExtensionAPI;
}

async function handler(extension: InlineExtension, pi: ExtensionAPI) {
	await (typeof extension === "function" ? extension : extension.factory)(pi);
	return vi.mocked(pi.on).mock.calls[0]![1] as (event: unknown) => unknown;
}

describe("VM activity", () => {
	it.each([
		[
			["exec", "wait"],
			["exec", "wait"],
		],
		[["run_code"], ["run_code"]],
		[["read", "bash"], []],
		[["codemode"], []],
	])("detects active entries %j", (active, expected) => {
		expect(activeVmEntryTools(api(active))).toEqual(expected);
	});
	it("requires both built-in source and exact built-in path", () => {
		expect(activeVmEntryTools(api(["exec"], "extension"))).toEqual([]);
		expect(activeVmEntryTools(api(["exec"], "builtin", "builtin:other"))).toEqual([]);
	});
	it("requires the verified entry to be active", () => {
		const pi = api(["exec"]);
		pi.getActiveTools = () => ["read"];
		expect(activeVmEntryTools(pi)).toEqual([]);
	});
	it("recognizes only Argon's own entry tools by name, source and path", () => {
		const tools = (source: string, path = "builtin:vm-codemode") =>
			api(["exec", "wait", "run_code"], source, path).getAllTools();
		for (const name of ["exec", "wait", "run_code"]) expect(isVmEntryTool(tools("builtin"), name)).toBe(true);
		expect(isVmEntryTool(tools("extension"), "exec")).toBe(false);
		expect(isVmEntryTool(tools("builtin", "builtin:other"), "wait")).toBe(false);
		expect(isVmEntryTool(tools("builtin"), "codemode")).toBe(false);
	});
});

describe("VM prompt guard", () => {
	it.each([["exec"], ["run_code"], ["codemode"], ["read"]])("guards sections for %s", async (entry) => {
		const run = await handler(createVmPromptGuardExtension(), api([entry]));
		const sections = { codemode: "api()", mcp_servers: "codemode servers", other: "keep" };
		expect(run({ systemPromptOptions: { sections } })).toBeUndefined();
		expect(sections).toEqual(
			entry === "exec" || entry === "run_code"
				? { other: "keep" }
				: { codemode: "api()", mcp_servers: "codemode servers", other: "keep" },
		);
	});
});

describe("VM top-level call guard", () => {
	it.each([["exec", "wait"], ["run_code"]])("guards calls for %j", async (...entries) => {
		const run = await handler(createVmCallGuardExtension(), api(entries));
		for (const toolName of entries) expect(run({ toolName })).toBeUndefined();
		for (const toolName of ["codemode", "tool_search"]) {
			expect(run({ toolName })).toEqual({
				block: true,
				reason: `\`${toolName}\` is not available in this mode. Use \`${entries[0]}\` and look tools up with \`ALL_TOOLS\`.`,
			});
		}
		expect(run({ toolName: "some-tool" })).toEqual({
			block: true,
			reason: `\`some-tool\` is not a top-level tool in this mode. Call it from \`${entries[0]}\` as \`tools.some_tool(...)\`.`,
		});
		expect(run({ toolName: "write", parentToolCallId: "parent" })).toBeUndefined();
		expect(run({ toolName: "codemode", parentToolCallId: "" })).toBeUndefined();
	});
	it("does nothing without a verified active VM entry", async () => {
		for (const pi of [api(["codemode"]), api(["exec"], "extension")]) {
			const run = await handler(createVmCallGuardExtension(), pi);
			expect(run({ toolName: "write" })).toBeUndefined();
		}
	});
});

it("registers the prompt guard immediately after MCP and after codemode", () => {
	const extensions = createBuiltinExtensions(new ArgonSettingsStore("/unused"), () => "on");
	const names = extensions.map((e) => e.name);
	expect(names.indexOf("argon-vm-prompt-guard")).toBe(names.indexOf("mcp") + 1);
	expect(names.indexOf("codemode")).toBeLessThan(names.indexOf("argon-vm-prompt-guard"));
	expect(extensions.at(-1)).toMatchObject({ builtin: true, hidden: true });
});
