import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { buildContextBreakdown, estimateTextTokens } from "../src/context-breakdown.ts";

describe("context-breakdown", () => {
	it("estimates CJK text more densely than ASCII", () => {
		const ascii = estimateTextTokens("hello world ".repeat(10));
		const cjk = estimateTextTokens("你好世界测试文本".repeat(10));
		expect(cjk).toBeGreaterThan(ascii);
	});

	it("normalizes used categories to actual totalTokens and computes autocompact headroom", () => {
		const branchEntries = [
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-12-12T00:00:00.000Z",
				message: { role: "user", content: [{ type: "text", text: "Old message before compaction" }] },
			},
			{
				type: "compaction",
				id: "cmp1",
				parentId: "u1",
				timestamp: "2026-12-12T00:05:00.000Z",
				summary: "Compacted earlier discussion.",
				firstKeptEntryId: "cmp1",
				tokensBefore: 50_000,
			},
			{
				type: "message",
				id: "u2",
				parentId: "cmp1",
				timestamp: "2026-12-12T00:06:00.000Z",
				message: { role: "user", content: [{ type: "text", text: "Explain the current architecture" }] },
			},
		] as unknown as SessionEntry[];

		const snapshot = buildContextBreakdown({
			sessionId: "s1",
			contextUsage: { tokens: 100_000, contextWindow: 400_000, percent: 25 },
			systemPrompt: "Base prompt\nAGENTS instructions here\nSkill one",
			agentsFiles: [{ path: "/repo/AGENTS.md", content: "AGENTS instructions here" }],
			skills: [{ name: "my-skill", description: "Skill one" }],
			allTools: [
				{ name: "read", description: "Read file", parameters: { type: "object" }, source: "builtin" },
				{
					name: "mcp__github__search",
					description: "Search GitHub",
					parameters: { type: "object" },
					namespace: "mcp__github",
					source: "mcp",
				},
				{ name: "bash", description: "Run shell", parameters: { type: "object" }, source: "builtin" },
			],
			activeToolNames: ["read", "mcp__github__search"],
			branchEntries,
			compactionSettings: { enabled: true, reserveTokens: 32_000, keepRecentTokens: 20_000 },
			mode: { id: "ptc", label: "PTC" },
		});

		expect(snapshot.totalTokens).toBe(100_000);
		expect(snapshot.autocompact.thresholdTokens).toBe(368_000);
		expect(snapshot.autocompact.remainingTokens).toBe(268_000);
		expect(snapshot.lastCompactionAt).toBe(Date.parse("2026-12-12T00:05:00.000Z"));
		expect(snapshot.mode.foldedToolCount).toBe(1);
		expect(snapshot.deferredTools?.count).toBe(1);

		const usedCategories = snapshot.categories.filter((c) => c.key !== "autocompactBuffer" && c.key !== "freeSpace");
		const usedSum = usedCategories.reduce((sum, c) => sum + c.tokens, 0);
		expect(usedSum).toBe(100_000);

		const buffer = snapshot.categories.find((c) => c.key === "autocompactBuffer");
		const free = snapshot.categories.find((c) => c.key === "freeSpace");
		expect(buffer?.tokens).toBe(32_000);
		expect(free?.tokens).toBe(268_000);
	});
});
