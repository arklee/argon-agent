import { afterEach, expect, it, vi } from "vitest";
import { InteractionBroker } from "../src/interactions.ts";
import { ArgonSandbox } from "../src/sandbox.ts";
import * as driver from "../src/sandbox-driver.ts";
import { SandboxProxy } from "../src/sandbox-proxy.ts";
import { ArgonSettingsStore } from "../src/settings.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.clearAllMocks();
});

const owner = {
	id: "owner",
	cwd: process.cwd(),
	allowedDomains: new Set<string>(),
	broker: new InteractionBroker({ onRequested() {}, onResolved() {} }),
};

const darwinSettings = () =>
	new ArgonSettingsStore("/argon", undefined, {
		supported: true,
		mechanism: "seatbelt",
		enforcement: "full",
		networkIsolation: true,
	});

const linuxSettings = () =>
	new ArgonSettingsStore("/argon", undefined, {
		supported: true,
		mechanism: "bwrap",
		enforcement: "partial",
		networkIsolation: false,
	});

it("fails closed on initialization failure, publishing the reason without spawning", async () => {
	const store = darwinSettings();
	const sandbox = new ArgonSandbox(store);
	vi.spyOn(SandboxProxy.prototype, "start").mockRejectedValue(new Error("bind EACCES"));
	const spawnSpy = vi.spyOn(driver, "spawnSandboxedArgv");

	await expect(
		sandbox.operations({ session: owner, toolCallId: "failed" }).exec("echo hello", process.cwd(), { onData() {} }),
	).rejects.toThrow("Sandbox initialization failed: bind EACCES");
	expect(store.support).toMatchObject({ supported: true, reason: expect.stringContaining("bind EACCES") });
	expect(spawnSpy).not.toHaveBeenCalled();
});

it("wraps each cwd independently, injects per-call proxy tokens, and annotates denials", async () => {
	const sandbox = new ArgonSandbox(darwinSettings());
	vi.spyOn(SandboxProxy.prototype, "start").mockResolvedValue(45678);
	vi.spyOn(SandboxProxy.prototype, "port", "get").mockReturnValue(45678);
	const spawnSpy = vi.spyOn(driver, "spawnSandboxedArgv").mockResolvedValue({
		exitCode: 1,
		outputTail: "touch: /Users/me/blocked: Operation not permitted",
	});

	const onData = vi.fn();
	for (const cwd of [process.cwd(), "/tmp"]) {
		await sandbox
			.operations({ session: owner, toolCallId: cwd })
			.exec("touch blocked", cwd, { onData, env: { PATH: process.env.PATH, BASH_ENV: "/untrusted" } });
	}

	expect(spawnSpy).toHaveBeenCalledTimes(2);
	const firstArgv = spawnSpy.mock.calls[0]?.[0] ?? [];
	const secondArgv = spawnSpy.mock.calls[1]?.[0] ?? [];
	expect(firstArgv[0]).toBe("/usr/bin/sandbox-exec");
	expect(firstArgv[2]).toContain(`(allow file-write* (subpath ${JSON.stringify(process.cwd())}))`);
	expect(secondArgv[2]).toContain('(allow file-write* (subpath "/private/tmp"))');

	const firstEnv = spawnSpy.mock.calls[0]?.[2]?.env;
	const secondEnv = spawnSpy.mock.calls[1]?.[2]?.env;
	expect(firstEnv?.BASH_ENV).toBeUndefined();
	expect(firstEnv?.HTTPS_PROXY).toMatch(/^http:\/\/argon:[^@]+@127\.0\.0\.1:45678$/);
	expect(firstEnv?.HTTPS_PROXY).not.toBe(secondEnv?.HTTPS_PROXY);

	expect(onData.mock.calls[0]?.[0].toString()).toContain('sandboxPermissions: "full-access"');
});

it("distinguishes bwrap runner failures from sandboxed command denials", async () => {
	const sandbox = new ArgonSandbox(linuxSettings());
	vi.spyOn(SandboxProxy.prototype, "start").mockResolvedValue(45679);
	vi.spyOn(SandboxProxy.prototype, "port", "get").mockReturnValue(45679);
	const spawnSpy = vi.spyOn(driver, "spawnSandboxedArgv").mockResolvedValue({
		exitCode: 1,
		outputTail: "bwrap: setting up uid map: Permission denied",
	});

	await expect(
		sandbox.operations({ session: owner, toolCallId: "bwrap-fail" }).exec("echo hi", process.cwd(), { onData() {} }),
	).rejects.toThrow("Sandbox runner failed: bwrap: setting up uid map: Permission denied");
	expect(spawnSpy.mock.calls[0]?.[2]?.env?.HTTPS_PROXY).toMatch(/^http:\/\/argon:[^@]+@127\.0\.0\.1:45679$/);
});
