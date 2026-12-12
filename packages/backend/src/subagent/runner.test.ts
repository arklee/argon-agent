import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSubagentCore } from "./prompt.ts";
import { findSubagentSessionFile, isSubagentSessionPath, resolveThinkingLevel, subagentSessionDir } from "./runner.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("subagent runner & display helpers", () => {
	it("validates subagent session paths against traversal", () => {
		expect(isSubagentSessionPath("/a/agent/sessions-subagents/proj/1.jsonl", "/a/agent")).toBe(true);
		expect(isSubagentSessionPath("/a/agent/sessions-subagents/../sessions/1.jsonl", "/a/agent")).toBe(false);
		expect(isSubagentSessionPath("/a/agent/sessions/1.jsonl", "/a/agent")).toBe(false);
	});

	it("resolves thinking level in priority order", () => {
		expect(resolveThinkingLevel("max", "low", "minimal")).toBe("max");
		expect(resolveThinkingLevel("invalid", "max", "low")).toBe("max");
		expect(resolveThinkingLevel(undefined, undefined, "max")).toBe("max");
		expect(resolveThinkingLevel("invalid", "medium", "low")).toBe("medium");
		expect(resolveThinkingLevel(undefined, undefined, "low")).toBe("low");
		expect(resolveThinkingLevel(undefined, undefined, undefined)).toBeUndefined();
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
