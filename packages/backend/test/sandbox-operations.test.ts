import { afterEach, expect, it, vi } from "vitest";
import { ExecSessionManager } from "../src/exec-session-manager.ts";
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
		networkIsolation: true,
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
	vi.spyOn(SandboxProxy.prototype, "socketDir", "get").mockReturnValue("/tmp/socket");
	const spawnSpy = vi.spyOn(driver, "spawnSandboxedArgv").mockResolvedValue({
		exitCode: 1,
		outputTail: "bwrap: setting up uid map: Permission denied",
	});

	await expect(
		sandbox.operations({ session: owner, toolCallId: "bwrap-fail" }).exec("echo hi", process.cwd(), { onData() {} }),
	).rejects.toThrow("Sandbox runner failed: bwrap: setting up uid map: Permission denied");
	expect(spawnSpy.mock.calls[0]?.[2]?.env?.HTTPS_PROXY).toMatch(/^http:\/\/argon:[^@]+@127\.0\.0\.1:45679$/);
});

it("keeps background exec_command network attribution after cell abort and cancels on stopAll", async () => {
	const sandbox = new ArgonSandbox(darwinSettings());
	vi.spyOn(SandboxProxy.prototype, "start").mockResolvedValue(45680);
	vi.spyOn(SandboxProxy.prototype, "port", "get").mockReturnValue(45680);

	let resolveSpawn!: (value: { exitCode: number | null; outputTail: string }) => void;
	const spawnSpy = vi.spyOn(driver, "spawnSandboxedArgv").mockImplementation(
		(_argv, _cwd, options) =>
			new Promise((resolve) => {
				resolveSpawn = resolve;
				options.signal?.addEventListener("abort", () => resolve({ exitCode: null, outputTail: "" }), { once: true });
			}),
	);

	const requested: string[] = [];
	const broker = new InteractionBroker({
		onRequested: (interaction) => requested.push(interaction.id),
		onResolved() {},
	});
	const session = { id: "bg-owner", cwd: process.cwd(), allowedDomains: new Set<string>(), broker };
	const manager = new ExecSessionManager(() => {});
	const cellController = new AbortController();

	try {
		const startPromise = manager.start(
			(processSignal, onData) =>
				sandbox
					.operations({ session, toolCallId: "exec-bg", codex: true })
					.exec("curl https://example.com", process.cwd(), { onData, signal: processSignal }),
			{ yield_time_ms: 250 },
			cellController.signal,
		);
		await vi.waitFor(() => expect(spawnSpy).toHaveBeenCalledOnce());
		const started = await startPromise;
		expect(started.session_id).toBeDefined();

		// VM cell finishes and aborts its initial signal; background process attribution must stay active.
		cellController.abort();
		const proxyUrl = spawnSpy.mock.calls[0]?.[2]?.env?.HTTPS_PROXY ?? "";
		const token = /^http:\/\/argon:([^@]+)@/.exec(proxyUrl)?.[1];
		expect(token).toBeTruthy();

		const askPromise = sandbox.askNetwork("example.com", 443, token);
		await vi.waitFor(() => expect(requested).toHaveLength(1));

		// Stopping the session aborts the process signal, which cancels the pending network approval.
		manager.stopAll();
		expect(await askPromise).toBe(false);
		resolveSpawn({ exitCode: null, outputTail: "" });
	} finally {
		await manager.dispose();
	}
});

it("rejects PTY input in the Windows ACL sandbox", async () => {
	const sandbox = new ArgonSandbox(
		new ArgonSettingsStore("/argon", undefined, {
			supported: true,
			mechanism: "windows-acl",
			enforcement: "partial",
			networkIsolation: false,
		}),
	);
	await expect(
		sandbox
			.operations({ session: owner, toolCallId: "tty", codex: true, ptyInput() {} }, { shell: "cmd.exe", args: ["/c"] })
			.exec("echo test", owner.cwd, { onData() {} }),
	).rejects.toThrow("PTY is unavailable in the Windows sandbox. Retry with tty: false.");
});
