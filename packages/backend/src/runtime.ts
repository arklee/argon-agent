import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { installCrashGuard } from "./crash-guard.ts";
import { configureHttpDispatcher } from "./http-proxy.ts";
import { configureFileLogging, createLogger, getLogLevel } from "./log.ts";
import { SessionRegistry } from "./registry.ts";
import { sandboxFor } from "./sandbox.ts";
import { startServer } from "./server.ts";
import { ArgonSettingsStore } from "./settings.ts";

const log = createLogger("runtime");

export function sessionIdleUnloadMs(): number | undefined {
	const raw = process.env.ARGON_SESSION_IDLE_UNLOAD_MS?.trim();
	if (raw === undefined) return undefined;
	const ms = Number(raw);
	if (/^\d+$/.test(raw) && Number.isSafeInteger(ms)) return ms;
	log.warn("Ignoring invalid ARGON_SESSION_IDLE_UNLOAD_MS, expected a non-negative integer in milliseconds");
	return undefined;
}

/** Shared Node lifecycle for CLI and the desktop utility process. */
export async function startBackend() {
	configureHttpDispatcher();
	const config = loadConfig();
	const logFile = configureFileLogging({ dir: join(config.argonHome, "logs"), filename: "backend.log" });
	log.info("backend starting", {
		version: config.environment.argonVersion,
		piVersion: config.environment.piVersion,
		node: process.versions.node,
		logLevel: getLogLevel(),
		logFile,
	});
	log.debug("backend config loaded", {
		argonHome: config.argonHome,
		host: config.host,
		port: config.port,
		socketPath: config.socketPath,
		sandboxSupported: config.environment.sandbox.supported,
		permissionModeOverride: config.permissionModeOverride,
	});
	const settings = new ArgonSettingsStore(config.argonHome, config.permissionModeOverride, config.environment.sandbox);
	await settings.load();
	configureHttpDispatcher(settings.get().proxy);
	const sandbox = sandboxFor(settings);
	if (config.environment.sandbox.supported) await sandbox.initialize().catch(() => {});
	const registry = await SessionRegistry.create({
		settings,
		argonHome: config.argonHome,
		agentDir: config.agentDir,
		documentsDir: config.documentsDir,
		idleUnloadMs: sessionIdleUnloadMs(),
	});
	const server = await startServer(registry, config).catch(async (error) => {
		await registry.dispose();
		await sandbox.dispose();
		throw error;
	});

	let closing: Promise<void> | undefined;
	const close = () => {
		closing ??= (async () => {
			removeCrashGuard();
			try {
				await server.close();
			} finally {
				await registry.dispose();
				await sandbox.dispose();
			}
		})();
		return closing;
	};
	// From here on a stray exception no longer ends every session (docs/process-isolation.md).
	const removeCrashGuard = installCrashGuard({ broadcast: (event) => registry.broadcast(event), close });

	return { config, url: server.url, close };
}
