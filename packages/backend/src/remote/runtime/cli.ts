import { spawn } from "node:child_process";
import { closeSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION } from "@argon/shared";
import { ARGON_VERSION } from "../../version.ts";
import { bridge } from "../bridge.ts";
import { CliError } from "./errors.ts";
import { launcher, launchMode, unitName } from "./launch-mode.ts";
import { type Layout, layout, openLog, prepare, privateDirectory, readService, type ServiceInfo } from "./layout.ts";
import { isHeld, pidHasLockFile, tryAcquire } from "./lock.ts";

const protocols = { protocolVersion: PROTOCOL_VERSION, minProtocolVersion: MIN_PROTOCOL_VERSION };
function print(value: object) {
	process.stdout.write(`${JSON.stringify({ ok: true, ...value })}\n`);
}

export async function reachable(path: string): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect(path);
		const finish = (value: boolean) => {
			socket.destroy();
			resolve(value);
		};
		socket.setTimeout(500, () => finish(false));
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
	});
}

async function held(paths: Layout): Promise<boolean> {
	try {
		await privateDirectory(paths.run, false);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
	return isHeld(paths.lock);
}

async function inspect(paths: Layout) {
	const running = await held(paths);
	const service = running ? await readService(paths) : undefined;
	return { running, reachable: running && !!service && (await reachable(service.socket)), service };
}

async function startInfo(paths: Layout, service: ServiceInfo, reused: boolean) {
	print({
		reused,
		token: await readFile(paths.token, "utf8"),
		socket: service.socket,
		pid: service.pid,
		version: service.version,
		installedVersion: ARGON_VERSION,
		...protocols,
		mode: service.mode,
		persistent: service.persistent,
		...(service.warning ? { warning: service.warning } : {}),
	});
}

async function start(home: string): Promise<void> {
	const paths = await prepare(home);
	const state = await inspect(paths);
	if (state.reachable && state.service) return startInfo(paths, state.service, true);
	// serve removes service.json when it takes the lock and writes it once listening: without it the
	// owner is most likely a concurrent start still coming up, so wait for it instead of failing.
	if (state.running && !state.service) return waitForOwner(paths, false);
	if (state.running) throw unreachableOwner();
	// Check helper availability here, so unsupported locking is reported by start, not a 30s timeout.
	const probe = await tryAcquire(paths.lock);
	if (!probe) return waitForOwner(paths, false);
	await probe.close();
	const mode = await launchMode();
	const env = {
		...process.env,
		ARGON_HOME: paths.home,
		ARGON_RUNTIME_MODE: mode.mode,
		ARGON_RUNTIME_PERSISTENT: String(mode.persistent),
	};
	const argv = [...launcher(), "serve", "--home", paths.home];
	if (mode.mode === "systemd") {
		const environment = Object.entries(env)
			.filter(([key, value]) => value !== undefined && key !== "ARGON_TOKEN")
			.map(([key]) => `--setenv=${key}`);
		await new Promise<void>((resolve, reject) => {
			const child = spawn(
				"systemd-run",
				[
					"--user",
					`--unit=${unitName(paths.home)}`,
					"--collect",
					"--quiet",
					`--working-directory=${process.cwd()}`,
					...environment,
					"--",
					...argv,
				],
				{ env, stdio: ["ignore", "ignore", "pipe"] },
			);
			// --setenv=NAME copies from the caller environment without putting secrets in argv.
			// Don't echo systemd diagnostics, which may still include environment values.
			child.stderr.resume();
			child.once("error", reject);
			child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`systemd-run failed (${code})`))));
		});
	} else {
		const fd = openLog(paths.log);
		try {
			await new Promise<void>((resolve, reject) => {
				const child = spawn(argv[0]!, argv.slice(1), { env, detached: true, stdio: ["ignore", fd, fd] });
				child.once("error", reject);
				child.once("spawn", () => {
					child.unref();
					resolve();
				});
			});
		} finally {
			closeSync(fd);
		}
	}
	return waitForOwner(paths, true);
}

function unreachableOwner(): CliError {
	return new CliError(
		3,
		"unreachable",
		"Existing owner holds the lock but is unreachable; it may be the Argon desktop app",
	);
}

/**
 * Wait up to the startup timeout for the lock owner to listen. `spawned`: this start launched serve
 * (timeout is its own failure); otherwise another owner was already starting, and one that never
 * answers (e.g. the desktop's embedded backend, which writes no service.json) is reported unreachable.
 */
async function waitForOwner(paths: Layout, spawned: boolean): Promise<void> {
	const deadline = Date.now() + 30_000;
	while (Date.now() < deadline) {
		const service = await readService(paths);
		if (service && (await isHeld(paths.lock)) && (await reachable(service.socket)))
			return startInfo(paths, service, !spawned);
		await delay(100);
	}
	if (!spawned) throw unreachableOwner();
	throw new CliError(6, "timeout", `Service startup timed out; inspect ${paths.log}`);
}

export async function runCli(command: string, args: string[]): Promise<void> {
	try {
		if (!["version", "start", "serve", "status", "stop", "wait-stopped", "bridge"].includes(command))
			throw new CliError(2, "bad_arguments", `Unknown command: ${command}`);
		let home = process.env.ARGON_HOME ?? join(homedir(), ".argon");
		let timeout = 30;
		let force = false;
		let socket: string | undefined;
		const seen = new Set<string>();
		for (let i = 0; i < args.length; i += 2) {
			const flag = args[i]!;
			if (flag === "--force" && command === "stop" && !seen.has(flag)) {
				force = true;
				seen.add(flag);
				i -= 1;
				continue;
			}
			const value = args[i + 1];
			if (!value || value.startsWith("--") || seen.has(flag))
				throw new CliError(2, "bad_arguments", "Invalid arguments");
			seen.add(flag);
			if (flag === "--home") home = value;
			else if (flag === "--socket" && command === "bridge") socket = value;
			else if (
				flag === "--timeout" &&
				(command === "wait-stopped" || command === "stop") &&
				Number.isFinite(Number(value)) &&
				Number(value) >= 0
			)
				timeout = Number(value);
			else throw new CliError(2, "bad_arguments", `Invalid argument: ${flag}`);
		}
		if (command === "version")
			return print({
				version: ARGON_VERSION,
				...protocols,
				platform: process.platform,
				arch: process.arch,
				features: ["stop-force", "reinstall"],
			});
		if (process.platform !== "linux" && process.platform !== "darwin")
			throw new CliError(4, "unsupported", "Remote services require Linux or macOS");
		home = resolve(home);
		if (command === "bridge") {
			bridge([
				"--home",
				home,
				...((socket ?? process.env.ARGON_SOCKET) ? ["--socket", (socket ?? process.env.ARGON_SOCKET)!] : []),
			]);
			return;
		}
		if (command === "start") return await start(home);
		if (command === "serve") {
			const { serve } = await import("./service.ts");
			return await serve(home);
		}
		const paths = layout(
			await realpath(home).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return home;
				throw error;
			}),
		);
		if (command === "wait-stopped") {
			const deadline = Date.now() + timeout * 1000;
			do {
				if (!(await held(paths))) return print({ stopped: true });
				if (Date.now() >= deadline) break;
				await delay(Math.min(100, deadline - Date.now()));
			} while (Date.now() <= deadline);
			throw new CliError(6, "timeout", "Service stop not confirmed before timeout");
		}
		const state = await inspect(paths);
		if (command === "status") {
			const info = state.service;
			return print({
				running: state.running,
				reachable: state.reachable,
				installedVersion: ARGON_VERSION,
				...(info ? { pid: info.pid, version: info.version, mode: info.mode, persistent: info.persistent } : {}),
			});
		}
		if (!state.running) return print(force ? { stopped: true } : { stopping: false });
		const service = state.service;
		if (!service || !(await pidHasLockFile(service.pid, paths.lock)) || !(await isHeld(paths.lock)))
			throw new CliError(3, "unreachable", "Cannot verify the service PID owns the held lock");
		process.kill(service.pid, "SIGTERM");
		if (force) {
			const deadline = Date.now() + timeout * 1000;
			while (Date.now() < deadline && (await held(paths))) await delay(100);
			if (await held(paths)) {
				if (service.mode === "systemd") {
					await new Promise<void>((resolve, reject) => {
						const child = spawn("systemctl", ["--user", "kill", "--signal=SIGKILL", unitName(paths.home)]);
						child.once("error", reject);
						child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error("systemd kill failed"))));
					});
				} else {
					try {
						process.kill(-service.pid, "SIGKILL");
					} catch {
						try {
							process.kill(service.pid, "SIGKILL");
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
						}
					}
				}
				const forcedDeadline = Date.now() + 10_000;
				while (Date.now() < forcedDeadline && (await held(paths))) await delay(100);
				if (await held(paths)) throw new CliError(6, "timeout", "Service stop not confirmed before timeout");
			}
			return print({ stopped: true });
		}
		print({ stopping: true });
	} catch (error) {
		const failure =
			error instanceof CliError
				? error
				: new CliError(1, "internal", error instanceof Error ? error.message : String(error));
		const output = `${JSON.stringify({ ok: false, code: failure.code, message: failure.message })}\n`;
		(command === "bridge" ? process.stderr : process.stdout).write(output);
		process.exitCode = failure.exitCode;
		// serve may already own a lock or have initialized SDK timers.
		if (command === "serve") process.exit(failure.exitCode);
	}
}
