import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import type { ShellEnvironmentSetting, ShellEnvironmentStatus } from "@argon/shared";

/** Shared by settings validation and the pre-bootstrap service reader; no pi imports. */
export function parseShellEnvironmentSetting(value: unknown): ShellEnvironmentSetting | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const { mode, shell } = value as Record<string, unknown>;
	if (mode !== "login" && mode !== "inherit") return undefined;
	if (shell === undefined || shell === "") return { mode };
	if (typeof shell !== "string" || !posix.isAbsolute(shell) || /[\0\r\n]/.test(shell) || shell.length > 4096)
		return undefined;
	return { mode, shell };
}

export async function readShellEnvironmentSetting(home: string): Promise<ShellEnvironmentSetting> {
	try {
		const data = JSON.parse((await readFile(join(home, "settings.json"), "utf8")).replace(/^\uFEFF/, ""));
		return parseShellEnvironmentSetting(data?.shellEnvironment) ?? { mode: "login" };
	} catch {
		return { mode: "login" };
	}
}

let serviceStatus: ShellEnvironmentStatus | undefined;

/** Only resident-service startup sets this; embedded and development backends leave it undefined. */
export function setServiceShellEnvironmentStatus(status: ShellEnvironmentStatus | undefined): void {
	serviceStatus = status && structuredClone(status);
}

export function getServiceShellEnvironmentStatus(): ShellEnvironmentStatus | undefined {
	return serviceStatus && structuredClone(serviceStatus);
}
