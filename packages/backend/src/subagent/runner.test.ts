import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { subagentDisplayFromResult } from "../tool-display.ts";
import { buildParentContext } from "./context.ts";
import { finalizeSubagentResult } from "./extension.ts";
import { buildSubagentCore } from "./prompt.ts";
import {
	findSubagentSessionFile,
	isSubagentSessionPath,
	resolveThinkingLevel,
	type SingleSubagentResult,
	subagentSessionDir,
} from "./runner.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("buildParentContext", () => {
	it("extracts user, assistant text, and compaction summaries while skipping tool results", () => {
		const entries = [
			{
				type: "compaction",
				id: "c1",
				parentId: null,
				timestamp: "2026-01-01T00:00:00Z",
				summary: "Earlier work summary",
				firstKeptEntryId: "m1",
				tokensBefore: 1000,
			},
			{
				type: "message",
				id: "m1",
				parentId: "c1",
				timestamp: "2026-01-01T00:00:01Z",
				message: { role: "user", content: "Investigate auth", timestamp: 1 },
			},
			{
				type: "message",
				id: "m2",
				parentId: "m1",
				timestamp: "2026-01-01T00:00:02Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Checking auth module." }],
					timestamp: 2,
				},
			},
			{
				type: "message",
				id: "m3",
				parentId: "m2",
				timestamp: "2026-01-01T00:00:03Z",
				message: {
					role: "toolResult",
					toolCallId: "t1",
					content: [{ type: "text", text: "huge output" }],
					timestamp: 3,
				},
			},
		] as unknown as SessionEntry[];

		const ctx = buildParentContext(entries);
		expect(ctx).toContain("[Summary]: Earlier work summary");
		expect(ctx).toContain("[User]: Investigate auth");
		expect(ctx).toContain("[Assistant]: Checking auth module.");
		expect(ctx).not.toContain("huge output");
	});
});

describe("subagent runner & display helpers", () => {
	it("validates subagent session paths against traversal", () => {
		expect(isSubagentSessionPath("/a/agent/sessions-subagents/proj/1.jsonl", "/a/agent")).toBe(true);
		expect(isSubagentSessionPath("/a/agent/sessions-subagents/../sessions/1.jsonl", "/a/agent")).toBe(false);
		expect(isSubagentSessionPath("/a/agent/sessions/1.jsonl", "/a/agent")).toBe(false);
	});

	it("resolves thinking level in priority order", () => {
		expect(resolveThinkingLevel("high", "low", "minimal")).toBe("high");
		expect(resolveThinkingLevel("invalid", "medium", "low")).toBe("medium");
		expect(resolveThinkingLevel(undefined, undefined, "low")).toBe("low");
		expect(resolveThinkingLevel(undefined, undefined, undefined)).toBeUndefined();
	});

	it("marks single failure and all-parallel failure as isError, but not partial parallel failure", () => {
		const ok: SingleSubagentResult = { agent: "Explore", task: "a", status: "done", tokens: 10, durationMs: 50 };
		const fail: SingleSubagentResult = {
			agent: "general-purpose",
			task: "b",
			status: "failed",
			tokens: 5,
			durationMs: 20,
			error: "boom",
		};
		expect((finalizeSubagentResult("single", [fail]) as { isError?: boolean }).isError).toBe(true);
		expect((finalizeSubagentResult("parallel", [ok, fail]) as { isError?: boolean }).isError).toBeUndefined();
		expect((finalizeSubagentResult("parallel", [fail, fail]) as { isError?: boolean }).isError).toBe(true);

		const display = subagentDisplayFromResult(finalizeSubagentResult("parallel", [ok, fail]));
		expect(display?.kind).toBe("subagent");
		if (display?.kind === "subagent") {
			expect(display.mode).toBe("parallel");
			expect(display.runs).toHaveLength(2);
			expect(display.runs[1]?.error).toBe("boom");
		}
	});

	it("resolves resume targets by sessionId or path and blocks traversal outside sessions-subagents", async () => {
		const agentDir = await mkdtemp(join(tmpdir(), "argon-subagent-resume-"));
		tempDirs.push(agentDir);
		const dir = subagentSessionDir(agentDir, "/repo/demo");
		await mkdir(dir, { recursive: true });
		const file = join(dir, "2026-01-01_child-abc123.jsonl");
		await writeFile(file, `${JSON.stringify({ type: "session", id: "sess-xyz", version: 3, cwd: "/repo/demo" })}\n`);

		expect(await findSubagentSessionFile(agentDir, file)).toBe(file);
		expect(await findSubagentSessionFile(agentDir, "sess-xyz")).toBe(file);
		await expect(findSubagentSessionFile(agentDir, join(agentDir, "auth.json"))).rejects.toThrow(
			/outside the subagent sessions directory/,
		);
		await expect(findSubagentSessionFile(agentDir, "missing-id")).rejects.toThrow(/not found/);
	});

	it("builds read-only vs writable core prompts without mixing edit guidance into read-only agents", () => {
		const readOnly = buildSubagentCore(true);
		expect(readOnly).toContain("Stay strictly read-only");
		expect(readOnly).not.toContain("edit or apply_patch");

		const writable = buildSubagentCore(false);
		expect(writable).toContain("edit or apply_patch");
		expect(writable).not.toContain("Stay strictly read-only");
	});
});
