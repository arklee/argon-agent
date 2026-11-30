import { loadConfig } from "./config.ts";
import { installCrashGuard } from "./crash-guard.ts";
import { configureHttpDispatcher } from "./http-proxy.ts";
import { SessionRegistry } from "./registry.ts";
import { sandboxFor } from "./sandbox.ts";
import { startServer } from "./server.ts";
import { ArgonSettingsStore } from "./settings.ts";

/** Shared Node lifecycle for CLI and the desktop utility process. */
export async function startBackend() {
	configureHttpDispatcher();
	const config = loadConfig();
	const settings = new ArgonSettingsStore(config.argonHome, config.permissionModeOverride, config.environment.sandbox);
	await settings.load();
	configureHttpDispatcher(settings.get().proxy);
	const sandbox = sandboxFor(settings);
	if (config.environment.sandbox.supported) await sandbox.initialize().catch(() => {});
	const registry = await SessionRegistry.create({
		settings,
		argonHome: config.argonHome,
		agentDir: config.agentDir,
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
