import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { userInfo } from "node:os";
import { promisify } from "node:util";
import { CliError } from "./errors.ts";

export interface LaunchMode {
	mode: "systemd" | "detached";
	persistent: boolean;
	warning?: string;
}
const exec = promisify(execFile);
async function probe(command: string, args: string[]): Promise<string | undefined> {
	try {
		return (await exec(command, args, { timeout: 2000, maxBuffer: 1024 * 1024 })).stdout.trim();
	} catch {
		return undefined;
	}
}

export async function launchMode(allowSystemd = true): Promise<LaunchMode> {
	if (process.platform === "darwin") return { mode: "detached", persistent: true };
	if (process.platform !== "linux") throw new CliError(4, "unsupported", "Remote services require Linux or macOS");
	const [manager, linger] = await Promise.all([
		probe("systemctl", ["--user", "show-environment"]),
		probe("loginctl", ["show-user", userInfo().username, "-p", "Linger"]),
	]);
	if (allowSystemd && manager !== undefined && linger === "Linger=yes") return { mode: "systemd", persistent: true };
	// Read the running logind setting first, then its merged configuration (including drop-ins).
	const live = await probe("busctl", [
		"get-property",
		"org.freedesktop.login1",
		"/org/freedesktop/login1",
		"org.freedesktop.login1.Manager",
		"KillUserProcesses",
	]);
	let kill = live === "b true" ? true : live === "b false" ? false : undefined;
	if (kill === undefined) {
		const config = await probe("systemd-analyze", ["cat-config", "systemd/logind.conf"]);
		let section = "";
		for (const line of config?.split("\n") ?? []) {
			const heading = line.trim().match(/^\[([^\]]+)\]$/);
			if (heading) section = heading[1]!;
			const setting = line.match(/^\s*KillUserProcesses\s*=\s*(yes|no|true|false|1|0)\s*$/i);
			if (section === "Login" && setting) kill = /^(yes|true|1)$/i.test(setting[1]!);
		}
	}
	return kill
		? { mode: "detached", persistent: false, warning: "kill-user-processes" }
		: { mode: "detached", persistent: true };
}

export function unitName(home: string): string {
	return `argon-${createHash("sha256").update(home).digest("hex").slice(0, 16)}`;
}

/** Preserve Node loader flags in development and the bundled script path in releases. */
export function launcher(): string[] {
	if (!process.argv[1]) throw new Error("Missing runtime launcher path");
	return [process.execPath, ...process.execArgv, process.argv[1]];
}
