import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ShellEnvironmentSetting } from "@argon/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.ts";
import { ArgonSettingsStore } from "../src/settings.ts";
import { desktopShellEnvironment, remoteShellEnvironment } from "../src/shell-environment.ts";
import { readShellEnvironmentSetting, setServiceShellEnvironmentStatus } from "../src/shell-environment-setting.ts";

let home: string;
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "argon-shell-"));
});
afterEach(async () => {
	setServiceShellEnvironmentStatus(undefined);
	await rm(home, { recursive: true, force: true });
});
async function shell(body: string) {
	const path = join(home, "shell");
	await writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
	return path;
}
const inherited = { PATH: "/inherited", SHELL: "/missing", ARGON_TOKEN: "launch", EXISTING: "launch" };
const capture = (path: string, timeoutMs = 2000) =>
	remoteShellEnvironment({ mode: "login", shell: path }, { env: inherited, timeoutMs, warn: vi.fn() });

it.each([
	["invalid_shell", undefined, "relative"],
	["spawn_failed", undefined, "/nonexistent/argon-shell"],
	["timeout", "/bin/sleep 10", undefined],
	["too_large", "/usr/bin/head -c 1048577 /dev/zero", undefined],
	["invalid_output", "printf 'secret garbage'", undefined],
	["invalid_output", "exit 1", undefined],
	[
		"no_path",
		'command=$(printf "%s" "$2" | /usr/bin/sed "s|/usr/bin/env -0|/usr/bin/true|"); eval "$command"',
		undefined,
	],
] as const)("classifies %s without disclosing shell output", async (reason, body, path) => {
	const result = await capture(path ?? (await shell(body!)), reason === "timeout" ? 30 : 2000);
	expect(result.env).toEqual(inherited);
	expect(result.status).toMatchObject({ source: "failed", reason });
	expect(JSON.stringify(result.status)).not.toContain("secret garbage");
});

it("inherit never executes the selected shell", async () => {
	const path = await shell(`/usr/bin/touch "${home}/ran"`);
	const result = await remoteShellEnvironment({ mode: "inherit", shell: path }, { env: inherited });
	expect(result).toEqual({
		env: inherited,
		status: { source: "inherited", setting: { mode: "inherit", shell: path } },
	});
	const { existsSync } = await import("node:fs");
	expect(existsSync(join(home, "ran"))).toBe(false);
});

it("uses the custom shell and preserves filtering and merge precedence", async () => {
	const path = await shell(
		'export PATH=/custom NEW_VALUE=added EXISTING=shell ARGON_TOKEN=secret PI_SECRET=secret NODE_OPTIONS=secret; eval "$2"',
	);
	const result = await capture(path);
	expect(result.status).toEqual({ source: "login", shell: path, setting: { mode: "login", shell: path } });
	expect(result.env).toMatchObject({ PATH: "/custom", NEW_VALUE: "added", EXISTING: "launch", ARGON_TOKEN: "launch" });
	expect(result.env.PI_SECRET).toBeUndefined();
	expect(result.env.NODE_OPTIONS).toBeUndefined();
});

it("keeps desktop terminal and Windows launches inherited and warns safely on failure", async () => {
	for (const options of [{ fromTerminal: true }, { platform: "win32" as const }])
		expect(await desktopShellEnvironment({ ...options, env: inherited })).toEqual(inherited);
	const warn = vi.fn();
	expect(await desktopShellEnvironment({ env: inherited, fromTerminal: false, platform: "linux", warn })).toEqual(
		inherited,
	);
	expect(warn).toHaveBeenCalledExactlyOnceWith(
		"Could not load desktop shell environment; using inherited environment.",
	);
});

it("defaults settings and replaces rather than merges shell overrides", async () => {
	const store = new ArgonSettingsStore(home);
	await store.load();
	expect(store.get().shellEnvironment).toEqual({ mode: "login" });
	await store.update({ shellEnvironment: { mode: "login", shell: "/bin/sh" } });
	await store.update({ shellEnvironment: { mode: "inherit" } });
	expect(store.get().shellEnvironment).toEqual({ mode: "inherit" });
	await store.update({ shellEnvironment: { mode: "login", shell: "" } });
	expect(store.get().shellEnvironment).toEqual({ mode: "login" });
	await store.load();
	expect(store.get().shellEnvironment).toEqual({ mode: "login" });
});

it.each([
	null,
	[],
	{},
	{ mode: "wrong" },
	...["relative", "C:\\shell", "/bad\0", "/bad\n", "/bad\r", `/${"x".repeat(4096)}`, 12].map((shell) => ({
		mode: "login",
		shell,
	})),
])("rejects invalid settings %# as bad_request", async (value) => {
	const store = new ArgonSettingsStore(home);
	await expect(store.update({ shellEnvironment: value as ShellEnvironmentSetting })).rejects.toMatchObject({
		code: "bad_request",
	});
	expect(store.get().shellEnvironment).toEqual({ mode: "login" });
});

it("reads pre-bootstrap settings tolerantly", async () => {
	expect(await readShellEnvironmentSetting(home)).toEqual({ mode: "login" });
	for (const text of ["{", "null", "[]", "{}", '{"shellEnvironment":{"mode":"wrong"}}']) {
		await writeFile(join(home, "settings.json"), text);
		expect(await readShellEnvironmentSetting(home)).toEqual({ mode: "login" });
	}
	await writeFile(join(home, "settings.json"), '{"shellEnvironment":{"mode":"login","shell":"/bin/custom"}}');
	expect(await readShellEnvironmentSetting(home)).toEqual({ mode: "login", shell: "/bin/custom" });
	const store = new ArgonSettingsStore(home);
	await store.load();
	expect(store.get().shellEnvironment).toEqual({ mode: "login", shell: "/bin/custom" });
});

it("reports startup status only when the resident service sets it, independent of later settings", async () => {
	const env = { ARGON_HOME: home, ARGON_ENV_NAME: "test" };
	expect(loadConfig(env).environment.shellEnvironment).toBeUndefined();
	setServiceShellEnvironmentStatus({ source: "inherited", setting: { mode: "inherit" } });
	const store = new ArgonSettingsStore(home);
	await store.update({ shellEnvironment: { mode: "login" } });
	expect(loadConfig(env).environment.shellEnvironment).toEqual({ source: "inherited", setting: { mode: "inherit" } });
});
