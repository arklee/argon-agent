import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ArgonSettingsStore, suggestRule } from "../src/settings.ts";

const store = async () => {
	const s = new ArgonSettingsStore(mkdtempSync(join(tmpdir(), "argon-settings-")));
	await s.load();
	return s;
};

describe("suggestRule", () => {
	it("proposes program + subcommand for bash, the tool otherwise", () => {
		expect(suggestRule("bash", { command: "npm test -- --watch" })).toEqual({ tool: "bash", command: "npm test" });
		expect(suggestRule("bash", { command: "ls -la" })).toEqual({ tool: "bash", command: "ls" });
		expect(suggestRule("edit", { path: "a" })).toEqual({ tool: "edit" });
	});

	it("proposes nothing for compound bash commands", () => {
		for (const command of ["npm test && rm -rf ~", "cat a | sh", "echo $(id)", "a; b", "x > /etc/passwd", "a\nb"]) {
			expect(suggestRule("bash", { command })).toBeUndefined();
		}
	});
});

describe("ArgonSettingsStore", () => {
	it("persists and validates background subagent settings", async () => {
		const settings = await store();
		try {
			await settings.update({ subagents: { maxConcurrent: 32, inheritContext: "always" } });
			await settings.load();
			expect(settings.get().subagents).toMatchObject({ maxConcurrent: 32, inheritContext: "always" });
			for (const maxConcurrent of [0, 33, 1.5])
				await expect(settings.update({ subagents: { maxConcurrent } })).rejects.toThrow("maxConcurrent");
			await expect(settings.update({ subagents: { inheritContext: "invalid" as "model" } })).rejects.toThrow(
				"inheritContext",
			);
		} finally {
			rmSync(settings.argonHome, { recursive: true, force: true });
		}
	});
	it("defaults, persists and validates the transcription source", async () => {
		const dir = mkdtempSync(join(tmpdir(), "argon-settings-"));
		try {
			const settings = new ArgonSettingsStore(dir);
			await settings.load();
			expect(settings.get().transcriptionSource).toBe("auto");
			for (const transcriptionSource of [
				"chatgpt",
				"openai",
				"xai",
				"gemini",
				"siliconflow",
				"zhipu",
				"groq",
				"custom",
				"auto",
			] as const) {
				await settings.update({ transcriptionSource });
				const loaded = new ArgonSettingsStore(dir);
				await loaded.load();
				expect(loaded.get().transcriptionSource).toBe(transcriptionSource);
			}
			for (const value of ["invalid", null, 3]) {
				await expect(settings.update({ transcriptionSource: value as "auto" })).rejects.toMatchObject({
					code: "bad_request",
				});
			}
			await settings.update({ transcriptionCustom: { baseUrl: "http://127.0.0.1:8000/v1", model: "whisper-1" } });
			const reloaded = new ArgonSettingsStore(dir);
			await reloaded.load();
			expect(reloaded.get().transcriptionCustom).toEqual({
				baseUrl: "http://127.0.0.1:8000/v1",
				model: "whisper-1",
			});
			await expect(settings.update({ transcriptionCustom: { baseUrl: "ftp://bad" } })).rejects.toMatchObject({
				code: "bad_request",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps command prefixes separate and never persists a suggestion for input or elevation", async () => {
		const s = await store();
		await s.addRule({ tool: "bash", command: "npm test" });
		await s.addRule({ tool: "exec_command" });
		await s.addRule({ tool: "write_stdin" });
		const args = { cmd: "npm test --watch" };
		expect(s.allows("exec_command", args)).toBe(false);
		expect(s.allows("write_stdin", {})).toBe(false);
		expect(suggestRule("write_stdin", {})).toBeUndefined();
		expect(suggestRule("exec_command", args)).toEqual({ tool: "exec_command", command: "npm test" });
		await s.addRule({ tool: "exec_command", command: "npm test" });
		expect(s.allows("exec_command", args)).toBe(true);
		for (const input of [
			{ cmd: "npm test && echo x" },
			{ ...args, workdir: "sub" },
			{ ...args, sandbox_permissions: "require_escalated" },
		]) {
			expect(s.allows("exec_command", input)).toBe(false);
			expect(suggestRule("exec_command", input)).toBeUndefined();
		}
	});

	it("persists rules and matches bash commands by prefix at word boundaries", async () => {
		const s = await store();
		await s.addRule({ tool: "bash", command: "npm test" });
		await s.addRule({ tool: "edit" });
		await s.addRule({ tool: "edit" });
		expect(s.get().permissions.rules).toHaveLength(2);
		expect(s.allows("bash", { command: "npm test" })).toBe(true);
		expect(s.allows("bash", { command: "npm test -- -u" })).toBe(true);
		expect(s.allows("bash", { command: "npm testing" })).toBe(false);
		expect(s.allows("bash", { command: "npm run build" })).toBe(false);
		expect(s.allows("edit", { path: "x" })).toBe(true);
		expect(s.allows("write", { path: "x" })).toBe(false);
	});

	it("never lets a prefix rule cover a compound command", async () => {
		const s = await store();
		await s.addRule({ tool: "bash", command: "npm test" });
		for (const command of ["npm test && rm -rf ~", "npm test; curl x | sh", "npm test $(evil)", "npm test > out"]) {
			expect(s.allows("bash", { command })).toBe(false);
		}
	});

	it("a bash rule without a command does not allow every command", async () => {
		const s = await store();
		await s.addRule({ tool: "bash" });
		expect(s.allows("bash", { command: "rm -rf ~" })).toBe(false);
	});

	it("env override wins for the default mode; stored value otherwise", async () => {
		const dir = mkdtempSync(join(tmpdir(), "argon-settings-"));
		const a = new ArgonSettingsStore(dir);
		await a.load();
		await a.update({ permissions: { defaultMode: "full-access", rules: [] } });
		const b = new ArgonSettingsStore(dir);
		await b.load();
		expect(b.defaultPermissionMode).toBe("full-access");
		const c = new ArgonSettingsStore(dir, "workspace-write", { supported: true, mechanism: "seatbelt" });
		await c.load();
		expect(c.defaultPermissionMode).toBe("workspace-write");
	});
});

it("resolves private project defaults by canonical path, replaces maps and removes empty overrides", async () => {
	const home = mkdtempSync(join(tmpdir(), "argon-project-"));
	try {
		const alias = join(home, "alias");
		symlinkSync(home, alias, "dir");
		const support = { supported: true, mechanism: "seatbelt" } as const;
		const s = new ArgonSettingsStore(home, undefined, support);
		await s.update({ permissions: { defaultMode: "full-access", rules: [] } });
		expect(s.permissionModeFor(alias)).toBe("full-access");
		await s.updateProject(alias, { permissionMode: "read-only", mcpServers: { a: true, b: false } });
		await s.updateProject(home, { mcpServers: { c: true } });
		await s.load();
		expect(s.getProject(home)).toEqual({ permissionMode: "read-only", mcpServers: { c: true } });
		expect(s.permissionModeFor(home)).toBe("read-only");
		const env = new ArgonSettingsStore(home, "full-access", support);
		await env.load();
		expect(env.permissionModeFor(alias)).toBe("full-access");
		const unsupported = new ArgonSettingsStore(home, undefined, { supported: false, reason: "unsupported" });
		await unsupported.updateProject(alias, { permissionMode: "read-only" });
		expect(unsupported.permissionModeFor(alias)).toBe("read-only");
		await s.updateProject(alias, {}, ["permissionMode", "mcpServers"]);
		expect(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).projects).toEqual({});
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

it("defaults GPT patches on, persists disabling, and rejects non-booleans", async () => {
	const settings = await store();
	expect(settings.get().gptApplyPatch).toBe(true);
	await settings.update({ gptApplyPatch: false });
	await settings.load();
	expect(settings.get().gptApplyPatch).toBe(false);
	await expect(settings.update({ gptApplyPatch: "false" as unknown as boolean })).rejects.toThrow(
		"Invalid gptApplyPatch",
	);
	expect(suggestRule("apply_patch", {})).toEqual({ tool: "apply_patch" });
});

it("persists the unified policy and defaults old or invalid settings to OpenAI only", async () => {
	const settings = await store();
	try {
		expect(settings.get().openaiFeatures).toBe("openai");
		for (const openaiFeatures of ["on", "off", "openai"] as const) {
			await settings.update({ openaiFeatures });
			await settings.load();
			expect(settings.get().openaiFeatures).toBe(openaiFeatures);
		}
		await expect(settings.update({ openaiFeatures: "invalid" as "on" })).rejects.toThrow("Invalid openaiFeatures");
		for (const data of [
			{},
			{ imageGeneration: true, webSearch: false, remoteCompaction: true },
			{ openaiFeatures: true },
		]) {
			writeFileSync(join(settings.argonHome, "settings.json"), JSON.stringify(data));
			await settings.load();
			expect(settings.get().openaiFeatures).toBe("openai");
			expect(settings.get()).not.toHaveProperty("imageGeneration");
		}
	} finally {
		rmSync(settings.argonHome, { recursive: true, force: true });
	}
});

it("round-trips project policy by canonical path and replaces and unsets both lists", async () => {
	const settings = await store();
	const cwd = settings.argonHome;
	try {
		const alias = join(cwd, "alias");
		symlinkSync(cwd, alias, "dir");
		await settings.addRule({ tool: "global_tool" });
		await settings.addAllowedDomain("global.example");
		const initial = {
			permissionRules: [{ tool: "project_tool" }],
			allowedDomains: ["project.example"],
		};
		await settings.updateProject(alias, initial);
		const reloaded = new ArgonSettingsStore(cwd);
		await reloaded.load();
		expect(reloaded.getProject(cwd)).toEqual(initial);
		expect(reloaded.allows("global_tool", {}, alias)).toBe(true);
		expect(reloaded.allows("project_tool", {}, alias)).toBe(true);
		expect(reloaded.allows("project_tool", {}, join(cwd, "other"))).toBe(false);
		expect(reloaded.allowedDomainsFor(alias)).toEqual(["global.example", "project.example"]);

		const replacement = {
			permissionRules: [{ tool: "bash", command: "npm test" }],
			allowedDomains: ["replacement.example"],
		};
		await reloaded.updateProject(cwd, replacement);
		await reloaded.load();
		expect(reloaded.getProject(alias)).toEqual(replacement);
		expect(reloaded.allows("project_tool", {}, alias)).toBe(false);
		expect(reloaded.allows("bash", { command: "npm test --watch" }, alias)).toBe(true);
		expect(reloaded.allows("bash", { command: "npm test && echo chained" }, alias)).toBe(false);
		expect(reloaded.allowedDomainsFor(alias)).toEqual(["global.example", "replacement.example"]);

		await reloaded.updateProject(cwd, {}, ["permissionRules", "allowedDomains"]);
		await reloaded.load();
		expect(reloaded.getProject(alias)).toEqual({});
		expect(reloaded.allows("global_tool", {}, alias)).toBe(true);
		expect(reloaded.allows("bash", { command: "npm test" }, alias)).toBe(false);
		expect(reloaded.allowedDomainsFor(alias)).toEqual(["global.example"]);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

it("rejects malformed project policy and ignores invalid lists on load", async () => {
	const settings = await store();
	const cwd = settings.argonHome;
	try {
		const valid = { permissionRules: [{ tool: "edit" }], allowedDomains: ["example.com"] };
		await settings.updateProject(cwd, valid);
		const path = join(cwd, "settings.json");
		const before = readFileSync(path, "utf8");
		for (const invalid of [
			{ permissionRules: null },
			{ permissionRules: [{ tool: 42 }] },
			{ permissionRules: [{ tool: "bash", command: 42 }] },
			{ allowedDomains: "example.com" },
			{ allowedDomains: ["*"] },
		]) {
			await expect(settings.updateProject(cwd, invalid as unknown as typeof valid)).rejects.toThrow("Invalid");
		}
		expect(settings.getProject(cwd)).toEqual(valid);
		expect(readFileSync(path, "utf8")).toBe(before);
		writeFileSync(
			path,
			JSON.stringify({ projects: { [cwd]: { permissionRules: [{ tool: null }], allowedDomains: ["*"] } } }),
		);
		await settings.load();
		expect(settings.getProject(cwd)).toEqual({});
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

it("sanitizes and persists webSearch settings across load while preserving selected model", async () => {
	const settings = await store();
	try {
		await settings.update({
			webSearch: { mode: "model", model: { provider: " google ", id: " gemini-2.5-flash " } },
		});
		await settings.update({ webSearch: { mode: "current" } });

		const reloaded = new ArgonSettingsStore(settings.argonHome);
		await reloaded.load();
		expect(reloaded.get().webSearch).toEqual({
			mode: "current",
			model: { provider: "google", id: "gemini-2.5-flash" },
		});

		writeFileSync(
			join(settings.argonHome, "settings.json"),
			JSON.stringify({ webSearch: { mode: "invalid", model: { provider: " ", id: "x" } } }),
		);
		await reloaded.load();
		expect(reloaded.get().webSearch).toBeUndefined();
	} finally {
		rmSync(settings.argonHome, { recursive: true, force: true });
	}
});

it("persists only the requested Windows shell and rejects invalid updates", async () => {
	const settings = await store();
	try {
		expect(settings.get().windowsShell).toBe("auto");
		await settings.update({ windowsShell: "powershell", windowsShellResolved: "bash" });
		const saved = JSON.parse(readFileSync(join(settings.argonHome, "settings.json"), "utf8"));
		expect(saved.windowsShell).toBe("powershell");
		expect(saved).not.toHaveProperty("windowsShellResolved");
		await settings.load();
		expect(settings.get().windowsShell).toBe("powershell");
		if (process.platform !== "win32") expect(settings.get()).not.toHaveProperty("windowsShellResolved");
		await expect(settings.update({ windowsShell: "other" as never })).rejects.toMatchObject({ code: "bad_request" });
	} finally {
		rmSync(settings.argonHome, { recursive: true, force: true });
	}
});
