import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

function executable(path: string) {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

export function findChrome(
	explicit?: string,
	{ platform = process.platform, env = process.env, home = homedir(), exists = executable } = {},
) {
	if (explicit) return exists(explicit) ? explicit : undefined;
	const candidates: string[] = [];
	if (platform === "darwin") {
		for (const name of ["Google Chrome", "Chromium", "Microsoft Edge"])
			for (const dir of ["/Applications", posix.join(home, "Applications")])
				candidates.push(posix.join(dir, `${name}.app`, "Contents/MacOS", name));
	} else if (platform === "win32") {
		for (const app of ["Google/Chrome/Application/chrome.exe", "Microsoft/Edge/Application/msedge.exe"])
			for (const dir of [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA])
				if (dir) candidates.push(win32.join(dir, app));
	} else {
		for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"])
			for (const dir of env.PATH?.split(":") ?? []) if (dir) candidates.push(posix.join(dir, name));
	}
	return candidates.find(exists);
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
