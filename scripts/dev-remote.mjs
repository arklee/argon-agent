#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { register } from "tsx/esm/api";

register();
const { defaultSocketPath } = await import("../packages/backend/src/remote/paths.ts");
const home = process.env.ARGON_REMOTE_HOME ?? join(homedir(), ".argon-dev-remote");
mkdirSync(home, { recursive: true, mode: 0o700 });
const socket = defaultSocketPath(home, process.getuid());
const env = {
	...process.env,
	ARGON_HOME: home,
	ARGON_SOCKET: socket,
	ARGON_TOKEN: randomBytes(32).toString("base64url"),
};
const children = [];
let exiting = false;
function stop(code = 0) {
	if (exiting) return;
	exiting = true;
	process.exitCode = code;
	for (const child of children) child.kill("SIGTERM");
	setTimeout(() => {
		for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
		process.exit(code);
	}, 3000).unref();
}
function start(args, stdio = "inherit", childEnv = env) {
	const child = spawn(process.execPath, args, { env: childEnv, stdio });
	children.push(child);
	child.on("error", (error) => {
		console.error(error);
		stop(1);
	});
	child.on("exit", (code) => stop(code ?? 0));
	return child;
}
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());
start(["node_modules/tsx/dist/cli.mjs", "watch", "packages/backend/src/main.ts"]);
const gateway = start(["--import", "tsx", "scripts/dev-gateway.ts"], ["ignore", "pipe", "inherit"]);
const lines = createInterface({ input: gateway.stdout });
lines.once("line", async (line) => {
	const { port, token } = JSON.parse(line);
	console.error(`gateway listening on ws://127.0.0.1:${port}/c/dev`);
	start(
		["node_modules/vite/bin/vite.js", "packages/web", "--host", "127.0.0.1", "--port", "5173", "--strictPort"],
		"inherit",
		{
			...env,
			VITE_ARGON_BACKEND_URL: `ws://127.0.0.1:${port}/c/dev`,
		},
	);
	const url = `http://127.0.0.1:5173/#token=${token}&backend=ws://127.0.0.1:${port}/c/dev`;
	const deadline = Date.now() + 30000;
	while (!exiting && Date.now() < deadline) {
		try {
			if ((await fetch("http://127.0.0.1:5173/")).ok) break;
		} catch {}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	if (exiting) return;
	console.log(`\n  Argon remote: ${url}\n`);
	if (
		!process.argv.includes("--no-open") &&
		!/^(1|true)$/i.test(process.env.ARGON_NO_OPEN ?? "") &&
		process.env.BROWSER?.toLowerCase() !== "none"
	)
		openBrowser(url);
});

function isWsl() {
	try {
		return /microsoft/i.test(readFileSync("/proc/version", "utf8"));
	} catch {
		return false;
	}
}
function openBrowser(target) {
	let command;
	let args;
	let cwd;
	if (process.env.BROWSER) [command, args] = [process.env.BROWSER, [target]];
	else if (process.platform === "darwin") [command, args] = ["open", [target]];
	else if (isWsl()) [command, args, cwd] = ["cmd.exe", ["/c", "start", '""', target], "/mnt/c"];
	else [command, args] = ["xdg-open", [target]];
	const child = spawn(command, args, { cwd, stdio: "ignore", detached: true });
	child.on("error", () => console.error("Could not open a browser; use the link above."));
	child.unref();
}
