import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import type { DetectedBrowser } from "@argon/shared";

function executable(path: string) {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

export interface DetectBrowsersOptions {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
	home?: string;
	exists?: (path: string) => boolean;
}

export function detectBrowsers({
	platform = process.platform,
	env = process.env,
	home = homedir(),
	exists = executable,
}: DetectBrowsersOptions = {}): DetectedBrowser[] {
	const candidates: DetectedBrowser[] = [];
	if (platform === "darwin") {
		for (const name of ["Google Chrome", "Google Chrome Canary", "Chromium", "Microsoft Edge", "Brave Browser"]) {
			for (const dir of ["/Applications", posix.join(home, "Applications")]) {
				candidates.push({ name, path: posix.join(dir, `${name}.app`, "Contents/MacOS", name) });
			}
		}
	} else if (platform === "win32") {
		const apps: Array<[string, string]> = [
			["Google Chrome", "Google/Chrome/Application/chrome.exe"],
			["Microsoft Edge", "Microsoft/Edge/Application/msedge.exe"],
			["Brave Browser", "BraveSoftware/Brave-Browser/Application/brave.exe"],
			["Chromium", "Chromium/Application/chrome.exe"],
		];
		for (const [name, app] of apps) {
			for (const dir of [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA]) {
				if (dir) candidates.push({ name, path: win32.join(dir, app) });
			}
		}
	} else {
		const bins: Array<[string, string]> = [
			["Google Chrome", "google-chrome"],
			["Google Chrome", "google-chrome-stable"],
			["Chromium", "chromium"],
			["Chromium", "chromium-browser"],
			["Microsoft Edge", "microsoft-edge"],
			["Brave Browser", "brave-browser"],
		];
		for (const [name, bin] of bins) {
			for (const dir of env.PATH?.split(":") ?? []) {
				if (dir) candidates.push({ name, path: posix.join(dir, bin) });
			}
		}
	}

	const seenNames = new Set<string>();
	const seenPaths = new Set<string>();
	const detected: DetectedBrowser[] = [];
	for (const candidate of candidates) {
		if (seenNames.has(candidate.name) || seenPaths.has(candidate.path)) continue;
		if (!exists(candidate.path)) continue;
		seenNames.add(candidate.name);
		seenPaths.add(candidate.path);
		detected.push(candidate);
	}
	return detected;
}

export function findChrome(explicit?: string, options?: DetectBrowsersOptions) {
	if (explicit) return (options?.exists ?? executable)(explicit) ? explicit : undefined;
	return detectBrowsers(options)[0]?.path;
}

/** The executable Argon would launch plus every detected browser, from a single scan. */
export function resolveChrome(explicit?: string, options?: DetectBrowsersOptions) {
	const detectedBrowsers = detectBrowsers(options);
	const executablePath = explicit
		? (options?.exists ?? executable)(explicit)
			? explicit
			: undefined
		: detectedBrowsers[0]?.path;
	return { executablePath, detectedBrowsers };
}

export function chromeArgs(port: string, profileDir: string) {
	return [
		`--remote-debugging-port=${port}`,
		`--user-data-dir=${profileDir}`,
		"--no-first-run",
		"--no-default-browser-check",
	];
}

export function launchCommand(path: string, port: string, profileDir: string, platform = process.platform) {
	const windows = platform === "win32";
	const quote = (s: string) => `"${windows ? s.replace(/["$`]/g, "`$&") : s.replace(/["$`\\]/g, "\\$&")}"`;
	return (windows ? "& " : "") + [quote(path), ...chromeArgs(port, quote(profileDir))].join(" ");
}
