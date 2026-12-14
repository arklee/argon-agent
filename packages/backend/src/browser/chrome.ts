import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { BrowserSettings, BrowserStatus } from "@argon/shared";
import { chromeArgs, launchCommand, resolveChrome } from "./chrome-path.ts";

export function resolveBrowserSettings(settings: BrowserSettings = {}, env: NodeJS.ProcessEnv = {}) {
	const { provider } = settings;
	const headless = settings.headless ?? env.ARGON_BROWSER_HEADLESS === "1";
	const mode =
		settings.mode ?? (provider === "extension" ? "extension" : provider !== "cdp" && headless ? "headless" : "chrome");
	return {
		mode,
		autoLaunch: settings.autoLaunch ?? (settings.mode !== undefined || provider !== "cdp"),
		cdpEndpoint: settings.cdpEndpoint?.trim() || env.ARGON_BROWSER_CDP_URL?.trim() || "http://127.0.0.1:9222",
		executablePath: settings.executablePath?.trim() || env.ARGON_BROWSER_EXECUTABLE?.trim(),
	};
}

export function parseEndpoint(input: string) {
	const value = input.trim();
	const url = new URL(value.includes("://") ? value : `http://${value}`);
	if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol) || url.port === "0")
		throw new Error("Invalid Chrome endpoint");
	const endpoint = url.pathname === "/" && !url.search && !url.hash ? url.origin : url.href;
	const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
	if (url.protocol.startsWith("ws")) {
		url.protocol = url.protocol === "ws:" ? "http:" : "https:";
		url.pathname = "/";
	}
	url.pathname = `${url.pathname.replace(/\/$/, "")}/json/version`;
	return { endpoint, local, port: url.port || (url.protocol === "https:" ? "443" : "80"), probeUrl: url.href };
}

export interface ChromeOptions {
	profileDir: string;
	cdpEndpoint?: string;
	executablePath?: string;
	autoLaunch?: boolean;
}

async function probe(url: string): Promise<string | undefined> {
	try {
		const response = await fetch(url, { signal: AbortSignal.timeout(1500), redirect: "error" });
		if (!response.ok) {
			await response.body?.cancel();
			return;
		}
		const data = (await response.json()) as { Browser?: unknown };
		if (typeof data.Browser === "string" && data.Browser) return data.Browser;
	} catch {
		/* Offline or a different service on this port. */
	}
}

const launches = new Map<string, Promise<string>>();
async function startChrome(path: string, profileDir: string, target: ReturnType<typeof parseEndpoint>) {
	const child = spawn(path, chromeArgs(target.port, profileDir), {
		detached: true,
		stdio: "ignore",
		windowsHide: false,
	});
	await new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.once("spawn", resolve);
	});
	child.unref();
	const deadline = Date.now() + 20000;
	do {
		const version = await probe(target.probeUrl);
		if (version) return version;
		await delay(250);
	} while (Date.now() < deadline);
	throw new Error(
		"Chrome did not become ready. Check whether another service owns the port or another Chrome has locked the profile.",
	);
}

export async function chromeStatus(options: ChromeOptions, launch = false): Promise<BrowserStatus> {
	const { cdpEndpoint, executablePath: explicit, autoLaunch } = resolveBrowserSettings(options, process.env);
	const target = parseEndpoint(cdpEndpoint);
	const { endpoint, port, local } = target;
	const { profileDir } = options;
	const { executablePath, detectedBrowsers } = resolveChrome(explicit);
	const command = local && executablePath ? launchCommand(executablePath, port, profileDir) : undefined;
	let browserVersion = await probe(target.probeUrl);
	const reason = !local
		? "Remote browsers must be started on their host."
		: !executablePath
			? "Chrome executable not found."
			: "";
	if (!browserVersion && launch) {
		if (!local || !executablePath) throw new Error(reason);
		let pending = launches.get(endpoint);
		if (!pending) {
			pending = startChrome(executablePath, profileDir, target).finally(() => launches.delete(endpoint));
			launches.set(endpoint, pending);
		}
		browserVersion = await pending;
	}
	return {
		mode: "chrome",
		endpoint,
		autoLaunch,
		profileDir,
		executablePath,
		detectedBrowsers,
		browserVersion,
		connected: !!browserVersion,
		canLaunch: !!command,
		launchCommand: command,
		error: browserVersion ? undefined : `Browser at ${endpoint} is not reachable. ${reason}`.trim(),
	};
}
