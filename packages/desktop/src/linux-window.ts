import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";

export interface LinuxWindowPreferences {
	systemTitleBar?: boolean;
	keepInBackground?: boolean;
}
export type LinuxWindowPatch = { systemTitleBar?: boolean; keepInBackground?: boolean | null };

export function parseWindowPreferences(text: string): LinuxWindowPreferences {
	try {
		const value: unknown = JSON.parse(text);
		if (!value || typeof value !== "object" || Array.isArray(value)) return {};
		const prefs = value as Record<string, unknown>;
		return {
			...(typeof prefs.systemTitleBar === "boolean" ? { systemTitleBar: prefs.systemTitleBar } : {}),
			...(typeof prefs.keepInBackground === "boolean" ? { keepInBackground: prefs.keepInBackground } : {}),
		};
	} catch {
		return {};
	}
}
export function mergeWindowPreferences(prefs: LinuxWindowPreferences, patch: LinuxWindowPatch): LinuxWindowPreferences {
	const next = { ...prefs };
	if (patch.systemTitleBar !== undefined) next.systemTitleBar = patch.systemTitleBar;
	if (patch.keepInBackground === null) delete next.keepInBackground;
	else if (patch.keepInBackground !== undefined) next.keepInBackground = patch.keepInBackground;
	return next;
}
export async function readWindowPreferences(path: string): Promise<LinuxWindowPreferences> {
	try {
		return parseWindowPreferences(await readFile(path, "utf8"));
	} catch {
		return {};
	}
}
export async function writeWindowPreferences(path: string, prefs: LinuxWindowPreferences): Promise<void> {
	await writeFile(path, `${JSON.stringify(prefs)}\n`, { mode: 0o600 });
}
export function parseTrayHostOutput(output: string): boolean {
	return /^\s*\(\s*<true>\s*,?\s*\)\s*$/.test(output) || /^\s*(?:variant\s+)?boolean\s+true\s*$/m.test(output);
}
export async function detectTrayHost(): Promise<boolean> {
	const run = promisify(execFile);
	const property = ["org.kde.StatusNotifierWatcher", "IsStatusNotifierHostRegistered"];
	try {
		const { stdout } = await run(
			"gdbus",
			[
				"call",
				"--session",
				"--dest",
				"org.kde.StatusNotifierWatcher",
				"--object-path",
				"/StatusNotifierWatcher",
				"--method",
				"org.freedesktop.DBus.Properties.Get",
				...property,
			],
			{ timeout: 1500 },
		);
		return parseTrayHostOutput(stdout);
	} catch {
		try {
			const { stdout } = await run(
				"dbus-send",
				[
					"--session",
					"--print-reply",
					"--dest=org.kde.StatusNotifierWatcher",
					"/StatusNotifierWatcher",
					"org.freedesktop.DBus.Properties.Get",
					...property.map((s) => `string:${s}`),
				],
				{ timeout: 1500 },
			);
			return parseTrayHostOutput(stdout);
		} catch {
			return false;
		}
	}
}
