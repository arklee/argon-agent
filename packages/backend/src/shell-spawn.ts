import { win32 } from "node:path";
import type { WindowsShellSetting } from "@argon/shared";
import {
	getPowerShellConfig,
	getShellConfig,
	SHELL_COMMAND_ENV_VAR,
	type ShellConfig,
} from "@earendil-works/pi-coding-agent";

export function shellSpawnSpec(config: ShellConfig, command: string): { argv: string[]; env: Record<string, string> } {
	const argv = [config.shell, ...config.args];
	switch (config.commandTransport) {
		case "stdin":
			throw new Error(
				"WSL bash launchers are not supported for model commands. Install Git for Windows, set shellPath, or use PowerShell.",
			);
		case "env":
			return { argv, env: { [SHELL_COMMAND_ENV_VAR]: command } };
		default:
			return { argv: [...argv, command], env: {} };
	}
}

export interface ModelShell {
	kind: "bash" | "powershell";
	shellPath?: string;
	config(): ShellConfig;
}

/** Only Windows auto-detection probes at setup. Missing executables fail when a command runs. */
export function resolveModelShell({
	platform = process.platform,
	windowsShell = "auto",
	shellPath,
	bash = getShellConfig,
	powershell = getPowerShellConfig,
}: {
	platform?: NodeJS.Platform;
	windowsShell?: WindowsShellSetting;
	shellPath?: string;
	bash?: typeof getShellConfig;
	powershell?: typeof getPowerShellConfig;
}): ModelShell {
	if (platform !== "win32" || windowsShell === "bash" || (windowsShell === "auto" && shellPath))
		return { kind: "bash", shellPath, config: () => bash(shellPath) };
	if (windowsShell === "auto") {
		try {
			const config = bash();
			if (config.commandTransport !== "stdin") return { kind: "bash", config: () => config };
		} catch {
			/* No usable Bash installation. */
		}
	}
	return { kind: "powershell", config: powershell };
}

// Keep in sync with pi dist/core/tools/powershell.js createLocalPowerShellOperations.
const UTF8_OUTPUT_PREFIX = "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n";
const WINDOWS_POWERSHELL_EXIT_SUFFIX =
	'\n;\nif ($?) { exit 0 }\nif (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }\nexit 1';
export function powerShellCommand(config: ShellConfig, command: string) {
	const suffix =
		win32.basename(config.shell).toLowerCase() === "powershell.exe" && !command.endsWith("`")
			? WINDOWS_POWERSHELL_EXIT_SUFFIX
			: "";
	return UTF8_OUTPUT_PREFIX + command + suffix;
}
