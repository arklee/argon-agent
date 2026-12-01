// Configure pi before evaluating any module that imports the SDK.
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import "../../backend/src/bootstrap.ts";

// Resolve unpacked packages (native addons, WASM, spawned binaries like magpie-pi) from
// app.asar.unpacked so import.meta.url / __dirname point to real filesystem paths, while
// letting their pure-JS dependencies fall back to app.asar.
registerHooks({
	resolve(specifier, context, nextResolve) {
		let result: ReturnType<typeof nextResolve>;
		try {
			result = nextResolve(specifier, context);
		} catch (error) {
			if (context.parentURL?.includes("/app.asar.unpacked/")) {
				return nextResolve(specifier, {
					...context,
					parentURL: context.parentURL.replace("/app.asar.unpacked/", "/app.asar/"),
				});
			}
			throw error;
		}
		if (result.url.startsWith("file://") && result.url.includes("/app.asar/node_modules/")) {
			const unpacked = result.url.replace("/app.asar/", "/app.asar.unpacked/");
			if (existsSync(fileURLToPath(unpacked))) return { ...result, url: unpacked };
		}
		return result;
	},
});

const { startBackend } = await import("../../backend/src/runtime.ts");
const starting = startBackend();
let closing = false;
const shutdown = async () => {
	if (closing) return;
	closing = true;
	try {
		await (await starting).close();
		process.exit(0);
	} catch (error) {
		console.error(error);
		process.exit(1);
	}
};
process.parentPort?.on("message", ({ data }) => {
	if (data === "shutdown") void shutdown();
});
process.on("SIGTERM", () => void shutdown());
const backend = await starting;
if (!closing) process.parentPort?.postMessage({ type: "ready", url: backend.url, node: process.versions.node });
