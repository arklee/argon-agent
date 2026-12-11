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

	it("counts the kept entries that precede the latest compaction", () => {
		const longText = "kept recent message ".repeat(200);
		const base = {
			sessionId: "s2",
			systemPrompt: "",
			agentsFiles: [],
			skills: [],
			allTools: [],
			activeToolNames: [],
			compactionSettings: { enabled: false, reserveTokens: 0, keepRecentTokens: 20_000 },
			mode: { id: "classic", label: "Classic" },
		};
		const entries = (firstKeptEntryId: string) =>
			[
				{
					type: "message",
					id: "old",
					parentId: null,
					timestamp: "2026-12-12T00:00:00.000Z",
					message: { role: "user", content: [{ type: "text", text: "summarized away ".repeat(200) }] },
				},
				{
					type: "message",
					id: "kept",
					parentId: "old",
					timestamp: "2026-12-12T00:01:00.000Z",
					message: { role: "user", content: [{ type: "text", text: longText }] },
				},
				{
					type: "compaction",
					id: "cmp",
					parentId: "kept",
					timestamp: "2026-12-12T00:02:00.000Z",
					summary: "Summary.",
					firstKeptEntryId,
					tokensBefore: 10_000,
				},
			] as unknown as SessionEntry[];

		const messagesOf = (firstKept: string) =>
			buildContextBreakdown({ ...base, branchEntries: entries(firstKept) }).categories.find(
				(c) => c.key === "messages",
			);
		const withKept = messagesOf("kept");
		const withoutKept = messagesOf("cmp");
		expect(withKept?.count).toBe(2);
		expect(withoutKept?.count).toBe(1);
		expect(withKept?.tokens ?? 0).toBeGreaterThan((withoutKept?.tokens ?? 0) + estimateTextTokens(longText) - 1);
	});

	it("never lets used tokens plus the autocompact buffer exceed the window", () => {
		const snapshot = buildContextBreakdown({
			sessionId: "s3",
			contextUsage: { tokens: 390_000, contextWindow: 400_000, percent: 97.5 },
			systemPrompt: "prompt",
			agentsFiles: [],
			skills: [],
			allTools: [],
			activeToolNames: [],
			branchEntries: [],
			compactionSettings: { enabled: true, reserveTokens: 32_000, keepRecentTokens: 20_000 },
			mode: { id: "classic", label: "Classic" },
		});
		const sum = snapshot.categories.reduce((acc, c) => acc + c.tokens, 0);
		expect(sum).toBe(400_000);
		expect(snapshot.categories.find((c) => c.key === "autocompactBuffer")?.tokens).toBe(10_000);
		expect(snapshot.autocompact.reserveTokens).toBe(32_000);
	});
});
