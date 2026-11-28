import { randomBytes } from "node:crypto";
import { unlink } from "node:fs/promises";
import { remoteShellEnvironment } from "../../shell-environment.ts";
import { readShellEnvironmentSetting, setServiceShellEnvironmentStatus } from "../../shell-environment-setting.ts";
import { ARGON_VERSION } from "../../version.ts";
import { defaultSocketPath } from "../paths.ts";
import { CliError } from "./errors.ts";
import { type LaunchMode, launchMode } from "./launch-mode.ts";
import { atomicWrite, prepare, redirectServiceLog, type ServiceInfo } from "./layout.ts";
import { tryAcquire } from "./lock.ts";

export async function serve(home: string): Promise<void> {
	const paths = await prepare(home);
	const lock = await tryAcquire(paths.lock);
	if (!lock) throw new CliError(5, "locked", "Another service holds the owner lock");
	// Never close the owner descriptor in this process: only process exit releases it.
	let backend: { close(): Promise<void> } | undefined;
	let stopping = false;
	let initialization: Promise<void>;
	const shutdown = async (code: number) => {
		if (stopping) return;
		stopping = true;
		try {
			await initialization.catch(() => {});
			await backend?.close();
		} catch (error) {
			console.error("Backend shutdown failed", error);
			code = 1;
		} finally {
			process.exit(code);
		}
	};
	process.on("SIGTERM", () => void shutdown(0));
	process.on("SIGINT", () => void shutdown(0));
	setInterval(() => {
		void lock.ownerIsCurrent().then((current) => {
			if (!current) {
				console.error("Owner lock file replaced; stopping service");
				void shutdown(1);
			}
		});
	}, 5000);
	initialization = (async () => {
		await redirectServiceLog(paths);
		console.error(`Owner lock helper: ${lock.helper}`);
		await unlink(paths.service).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
		process.env.ARGON_HOME = paths.home;
		// Resolve with the launch environment, matching bridge even if shell startup changes TMPDIR/XDG.
		process.env.ARGON_SOCKET ??= defaultSocketPath(paths.home, process.getuid!());
		const setting = await readShellEnvironmentSetting(paths.home);
		const shellEnvironment = await remoteShellEnvironment(setting);
		Object.assign(process.env, shellEnvironment.env);
		setServiceShellEnvironmentStatus(shellEnvironment.status);
		process.env.ARGON_TOKEN = randomBytes(32).toString("base64url");
		await atomicWrite(paths.token, process.env.ARGON_TOKEN);
		if (stopping || !(await lock.ownerIsCurrent())) throw new Error("Owner lock changed during startup");
		let mode: LaunchMode;
		if (process.env.ARGON_RUNTIME_MODE === "systemd" || process.env.ARGON_RUNTIME_MODE === "detached") {
			mode = {
				mode: process.env.ARGON_RUNTIME_MODE,
				persistent: process.env.ARGON_RUNTIME_PERSISTENT !== "false",
				...(process.env.ARGON_RUNTIME_PERSISTENT === "false" ? { warning: "kill-user-processes" } : {}),
			};
		} else mode = await launchMode(false);
		await import("../../bootstrap.ts");
		const { startBackend } = await import("../../runtime.ts");
		backend = await startBackend();
		if (stopping || !(await lock.ownerIsCurrent())) throw new Error("Owner lock changed during startup");
		const info: ServiceInfo = {
			pid: process.pid,
			version: ARGON_VERSION,
			...mode,
			socket: process.env.ARGON_SOCKET,
			startedAt: new Date().toISOString(),
		};
		await atomicWrite(paths.service, `${JSON.stringify(info)}\n`);
		process.stdout.write(`${JSON.stringify({ ok: true, ...info })}\n`);
	})();
	try {
		await initialization;
	} catch (error) {
		console.error("Service failed to start", error);
		process.stdout.write(
			`${JSON.stringify({ ok: false, code: "internal", message: error instanceof Error ? error.message : String(error) })}\n`,
		);
		await shutdown(1);
	}
}
