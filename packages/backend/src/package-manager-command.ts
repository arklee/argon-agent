/** Package command selection is global-only and never downloads a runtime. */
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import type { PackageManagerInfo } from "@argon/shared";
import { SettingsManager } from "@earendil-works/pi-coding-agent";

export interface PackageBunHost {
	bunForPackages(): Promise<PackageManagerInfo | undefined>;
}

/** Probe executables without invoking a shell or running user configuration just to render settings. */
export function commandAvailable(command: string): boolean {
	const paths =
		isAbsolute(command) || /[\\/]/.test(command)
			? [resolve(command)]
			: (process.env.PATH ?? "")
					.split(delimiter)
					.filter(Boolean)
					.map((dir) => join(dir, command));
	const suffixes =
		process.platform === "win32" ? ["", ...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")] : [""];
	return paths.some((path) =>
		suffixes.some((suffix) => {
			try {
				accessSync(path + suffix, process.platform === "win32" ? constants.F_OK : constants.X_OK);
				return statSync(path + suffix).isFile();
			} catch {
				return false;
			}
		}),
	);
}

export async function selectPackageManager(
	agentDir: string,
	deps: PackageBunHost & { commandAvailable?: (command: string) => boolean },
): Promise<PackageManagerInfo> {
	const settings = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
	const errors = settings.drainErrors();
	if (errors.length) throw new Error(`Cannot read package settings: ${errors.map((e) => String(e.error)).join("; ")}`);
	const configured = settings.getNpmCommand();
	if (configured !== undefined) return { kind: "configured", command: configured[0] };
	if ((deps.commandAvailable ?? commandAvailable)("npm")) return { kind: "npm", command: "npm" };
	return (await deps.bunForPackages()) ?? { kind: "bun-download" };
}

export function applyPackageManager(settings: SettingsManager, choice: PackageManagerInfo): void {
	if ((choice.kind === "bun-system" || choice.kind === "bun-managed") && choice.command)
		settings.applyOverrides({ npmCommand: [choice.command] });
}

/** pi reloads settings before resource resolution; keep transient overrides out of storage. */
export async function configureSessionPackageManager(
	settings: SettingsManager,
	agentDir: string,
	deps: PackageBunHost & { commandAvailable?: (command: string) => boolean },
): Promise<void> {
	let choice = await selectPackageManager(agentDir, deps);
	const apply = () => {
		if (settings.getGlobalSettings().npmCommand === undefined) applyPackageManager(settings, choice);
	};
	// pi's setters also rebuild effective settings. Package managers read through this getter.
	const getNpmCommand = settings.getNpmCommand.bind(settings);
	settings.getNpmCommand = () => {
		apply();
		return getNpmCommand();
	};
	const reload = settings.reload.bind(settings);
	settings.reload = async () => {
		await reload();
		choice = await selectPackageManager(agentDir, deps);
		apply();
	};
	const setProjectTrusted = settings.setProjectTrusted.bind(settings);
	settings.setProjectTrusted = (trusted) => {
		setProjectTrusted(trusted);
		apply();
	};
	apply();
}
