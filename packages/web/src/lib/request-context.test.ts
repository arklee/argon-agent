import type { AvailableToolInfo, EntryTrace } from "@argon/shared";
import { describe, expect, it } from "vitest";
import { buildContextBreakdown, promptTokensOf } from "./request-context";

const trace: EntryTrace = {
	entryId: "a",
	timestamp: 0,
	tools: [
		{ name: "read", schemaChars: 100 },
		{ name: "mcp__gh__search", schemaChars: 300 },
		{ name: "web_search", schemaChars: 200 },
		{ name: "bash", schemaChars: 400 },
	],
	contextMessages: [],
	breakdown: { systemChars: 1000, toolsChars: 1000, historyChars: 1500, newMessagesChars: 500, totalChars: 4000 },
};

const tools: AvailableToolInfo[] = [
	{ name: "read", description: "", source: "builtin" },
	{ name: "bash", description: "", source: "builtin" },
	{ name: "web_search", description: "", source: "extension" },
	{ name: "mcp__gh__search", description: "", source: "mcp" },
	{ name: "mcp__gh__issue", description: "", source: "mcp", exposure: "deferred" },
];

describe("buildContextBreakdown", () => {
	it("scales categories to reported prompt tokens and groups tools by source", () => {
		const usage = { input: 100, output: 50, cacheRead: 1900, cacheWrite: 0, totalTokens: 2050, costTotal: 0 };
		const b = buildContextBreakdown(trace, usage, tools);
		expect(b.promptTokens).toBe(2000);
		expect(b.estimated).toBe(false);
		const by = Object.fromEntries(b.categories.map((c) => [c.key, c]));
		expect(by.system?.tokens).toBe(500);
		expect(by.builtinTools?.tools?.map((t) => t.name)).toEqual(["bash", "read"]);
		expect(by.builtinTools?.tokens).toBe(250);
		expect(by.extensionTools?.tokens).toBe(100);
		expect(by.mcpTools?.tokens).toBe(150);
		expect(b.categories.reduce((s, c) => s + c.tokens, 0)).toBe(2000);
		expect(b.notLoadedTools.map((t) => t.name)).toEqual(["mcp__gh__issue"]);
	});

	it("falls back to a chars/4 estimate without usage", () => {
		const b = buildContextBreakdown(trace, undefined, []);
		expect(b.estimated).toBe(true);
		expect(b.promptTokens).toBe(1000);
		// Unknown tools count as extension tools, except mcp__-prefixed names.
		expect(b.categories.find((c) => c.key === "mcpTools")?.tools?.length).toBe(1);
	});
});

describe("promptTokensOf", () => {
	it("sums input and cache", () => {
		expect(promptTokensOf({ input: 1, output: 9, cacheRead: 2, cacheWrite: 3, totalTokens: 15, costTotal: 0 })).toBe(6);
		expect(promptTokensOf(undefined)).toBeUndefined();
	});
});
