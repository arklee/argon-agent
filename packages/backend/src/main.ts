#!/usr/bin/env node
/** Argon backend entry point: `tsx src/main.ts`; the desktop utility entry shares runtime.ts. */

async function main(): Promise<void> {
	const { log } = await import("./log.ts");
	await import("./bootstrap.ts");
	const { startBackend } = await import("./runtime.ts");
	const backend = await startBackend();
	const { config } = backend;
	log.info(`Argon backend ${config.environment.argonVersion} (pi ${config.environment.piVersion})`);
	log.info(`listening on ${backend.url}  environment=${config.environment.name} (${config.environment.id})`);
	if (!process.env.ARGON_TOKEN) {
		log.info(`token: ${config.token}`);
	}

	let shuttingDown = false;
	const shutdown = async (signal: string) => {
		if (shuttingDown) {
			log.warn(`${signal} again, exiting immediately`);
			process.exit(1);
		}
		shuttingDown = true;
		log.info(`${signal} received, shutting down`);
		await backend.close().catch((error) => log.error("backend close failed", error));
		process.exit(0);
	};
	process.on("SIGINT", () => void shutdown("SIGINT"));
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

if (process.argv[2]) {
	const { runCli } = await import("./remote/runtime/cli.ts");
	await runCli(process.argv[2], process.argv.slice(3));
} else
	main().catch(async (error) => {
		const { log } = await import("./log.ts");
		log.error("backend failed to start", error);
		process.exit(1);
	});

export {};
