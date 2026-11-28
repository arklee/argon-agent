import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir, userInfo } from "node:os";
import { posix } from "node:path";
import type { ShellEnvironmentSetting, ShellEnvironmentStatus } from "@argon/shared";

type FailureReason = NonNullable<ShellEnvironmentStatus["reason"]>;
class CaptureError extends Error {
	constructor(readonly reason: FailureReason) {
		super(reason);
	}
}

/** Desktop launchers lack terminal initialization. Ordinary terminal CLI entry points skip this. */
export async function desktopShellEnvironment(
	options: {
		env?: NodeJS.ProcessEnv;
		platform?: NodeJS.Platform;
		fromTerminal?: boolean;
		timeoutMs?: number;
		warn?: (message: string) => void;
	} = {},
): Promise<NodeJS.ProcessEnv> {
	const env = { ...(options.env ?? process.env) };
	const platform = options.platform ?? process.platform;
	const fromTerminal = options.fromTerminal ?? Boolean(process.stdin.isTTY || (env.TERM && env.TERM !== "dumb"));
	if (platform === "win32" || fromTerminal) return env;
	const result = await remoteShellEnvironment({ mode: "login" }, { ...options, env, platform, warn: () => {} });
	if (result.status.source === "failed")
		(options.warn ?? console.warn)("Could not load desktop shell environment; using inherited environment.");
	return result.env;
}

/** Capture once at service startup, independently of whether the launcher has a terminal. */
export async function remoteShellEnvironment(
	setting: ShellEnvironmentSetting,
	options: {
		env?: NodeJS.ProcessEnv;
		platform?: NodeJS.Platform;
		timeoutMs?: number;
		warn?: (message: string) => void;
	} = {},
): Promise<{ env: NodeJS.ProcessEnv; status: ShellEnvironmentStatus }> {
	const env = { ...(options.env ?? process.env) };
	const used = { ...setting };
	if (used.mode === "inherit") return { env, status: { source: "inherited", setting: used } };
	let shell: string | undefined;
	try {
		const platform = options.platform ?? process.platform;
		shell = used.shell || env.SHELL || userInfo().shell || (platform === "darwin" ? "/bin/zsh" : "/bin/sh");
		if (!posix.isAbsolute(shell)) throw new CaptureError("invalid_shell");
		const captured = await captureEnvironment(shell, env, options.timeoutMs ?? 10_000);
		// Startup files cannot change Argon's launch configuration.
		for (const key of Object.keys(captured)) {
			if (
				/^(ARGON_|PI_|ELECTRON_)/.test(key) ||
				["NODE_OPTIONS", "NODE_PATH", "PWD", "OLDPWD", "SHLVL", "_"].includes(key)
			)
				delete captured[key];
		}
		return { env: { ...captured, ...env, PATH: captured.PATH }, status: { source: "login", shell, setting: used } };
	} catch (error) {
		const reason = error instanceof CaptureError ? error.reason : "spawn_failed";
		// Never log shell output or error objects: they may contain credentials.
		(options.warn ?? console.warn)("Could not load remote shell environment; using inherited environment.");
		return { env, status: { source: "failed", shell, reason, setting: used } };
	}
}

function captureEnvironment(shell: string, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<NodeJS.ProcessEnv> {
	return new Promise((resolve, reject) => {
		const marker = `\0argon-${randomUUID()}\0`;
		const printMarker = `/usr/bin/printf '\\0${marker.slice(1, -1)}\\0'`;
		const child = spawn(shell, ["-ilc", `${printMarker}; /usr/bin/env -0; ${printMarker}`], {
			cwd: homedir(),
			env,
			detached: true,
			stdio: ["ignore", "pipe", "ignore"],
		});
		const chunks: Buffer[] = [];
		let size = 0;
		let done = false;
		const finish = (error?: Error, result?: NodeJS.ProcessEnv) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			if (error) {
				// Also stop startup-script children that may still hold stdout open.
				try {
					if (child.pid) process.kill(-child.pid, "SIGKILL");
				} catch {}
				child.stdout.destroy();
				reject(error);
			} else resolve(result!);
		};
		const timer = setTimeout(() => finish(new CaptureError("timeout")), timeoutMs);
		child.on("error", () => finish(new CaptureError("spawn_failed")));
		child.stdout.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > 1024 * 1024) finish(new CaptureError("too_large"));
			else chunks.push(chunk);
		});
		child.on("close", (code) => {
			if (done) return;
			const output = Buffer.concat(chunks).toString("utf8");
			const start = output.indexOf(marker);
			const end = output.indexOf(marker, start + marker.length);
			if (code !== 0 || start < 0 || end < 0) return finish(new CaptureError("invalid_output"));
			const result: NodeJS.ProcessEnv = {};
			for (const entry of output.slice(start + marker.length, end).split("\0")) {
				const equals = entry.indexOf("=");
				if (equals > 0)
					Object.defineProperty(result, entry.slice(0, equals), {
						value: entry.slice(equals + 1),
						enumerable: true,
						configurable: true,
						writable: true,
					});
			}
			if (!result.PATH) return finish(new CaptureError("no_path"));
			finish(undefined, result);
		});
	});
}
