import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readAuthText, readSettingsText, writeAuthText, writeSettingsText } from "../src/settings.ts";

let dir: string;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "argon-config-"));
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("auth.json text", () => {
	it("reads, validates JSON object, writes with 0600 mode, and detects conflicts", async () => {
		const agentDir = join(dir, "agent");
		const authPath = join(agentDir, "auth.json");

		const empty = readAuthText(agentDir);
		expect(empty).toEqual({
			path: authPath,
			text: "",
			version: createHash("sha256").update("").digest("hex"),
		});

		const validText = `${JSON.stringify({ openai: { type: "api_key", key: "sk-test" } }, null, 2)}\n`;
		const saved = writeAuthText(agentDir, validText, empty.version);
		if (process.platform !== "win32") {
			expect((await stat(authPath)).mode & 0o777).toBe(0o600);
		}
		expect(readAuthText(agentDir).text).toBe(validText);

		for (const bad of ["{", "[]"]) {
			expect(() => writeAuthText(agentDir, bad, saved.version)).toThrow(
				expect.objectContaining({ code: "bad_request" }),
			);
		}
		expect(readAuthText(agentDir).text).toBe(validText);
		expect(() => writeAuthText(agentDir, "{}\n", empty.version)).toThrow(expect.objectContaining({ code: "conflict" }));
	});
});

describe("settings.json text", () => {
	it("reads and writes global and project settings.json with validation and conflict checks", async () => {
		const agentDir = join(dir, "agent");
		const projectDir = join(dir, "repo");
		await mkdir(projectDir, { recursive: true });

		const emptyGlobal = readSettingsText(agentDir, { scope: "global" });
		expect(emptyGlobal.path).toBe(join(agentDir, "settings.json"));
		expect(emptyGlobal.text).toBe("");

		const globalText = '{"defaultThinkingLevel": "high"}\n';
		const savedGlobal = writeSettingsText(agentDir, { scope: "global" }, globalText, emptyGlobal.version);
		expect(readSettingsText(agentDir, { scope: "global" }).text).toBe(globalText);
		expect(() => writeSettingsText(agentDir, { scope: "global" }, "{}\n", emptyGlobal.version)).toThrow(
			expect.objectContaining({ code: "conflict" }),
		);
		expect(() => writeSettingsText(agentDir, { scope: "global" }, "[]", savedGlobal.version)).toThrow(
			expect.objectContaining({ code: "bad_request" }),
		);

		const emptyProject = readSettingsText(agentDir, { scope: "project", cwd: projectDir });
		expect(emptyProject.path).toBe(join(projectDir, ".argon", "settings.json"));
		const projectText = '{"compaction": {"enabled": false}}\n';
		writeSettingsText(agentDir, { scope: "project", cwd: projectDir }, projectText, emptyProject.version);
		expect(readSettingsText(agentDir, { scope: "project", cwd: projectDir }).text).toBe(projectText);

		expect(() => readSettingsText(agentDir, { scope: "project", cwd: join(dir, "missing") })).toThrow(
			expect.objectContaining({ code: "bad_request" }),
		);
	});
});
