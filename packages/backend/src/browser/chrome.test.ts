import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { chromeStatus } from "./chrome.ts";
import { detectBrowsers } from "./chrome-path.ts";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

afterEach(() => vi.restoreAllMocks());

it("probes without launching, then starts a detached browser and waits for CDP", async () => {
	const options = {
		profileDir: "my profile",
		executablePath: process.execPath,
		cdpEndpoint: "localhost:9777",
		autoLaunch: false,
	};
	const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
	vi.mocked(spawn).mockImplementation(() => {
		queueMicrotask(() => child.emit("spawn"));
		return child as never;
	});
	const fetch = vi
		.spyOn(globalThis, "fetch")
		.mockRejectedValueOnce(new Error("offline"))
		.mockRejectedValueOnce(new Error("offline"))
		.mockResolvedValueOnce(Response.json({}))
		.mockResolvedValueOnce(Response.json({ Browser: "Chrome/143" }));
	const initial = await chromeStatus(options);
	expect(initial).toMatchObject({ connected: false, canLaunch: true, autoLaunch: false });
	expect(Array.isArray(initial.detectedBrowsers)).toBe(true);
	expect(spawn).not.toHaveBeenCalled();
	expect(await chromeStatus(options, true)).toMatchObject({ connected: true, browserVersion: "Chrome/143" });
	expect(fetch).toHaveBeenCalledTimes(4);
	expect(spawn).toHaveBeenCalledExactlyOnceWith(
		process.execPath,
		["--remote-debugging-port=9777", "--user-data-dir=my profile", "--no-first-run", "--no-default-browser-check"],
		{ detached: true, stdio: "ignore", windowsHide: false },
	);
	expect(child.unref).toHaveBeenCalledOnce();
});

it("detects installed browsers per platform and deduplicates by name", () => {
	const macFound = new Set([
		"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/Users/alice/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
		"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
	]);
	expect(detectBrowsers({ platform: "darwin", home: "/Users/alice", exists: (p) => macFound.has(p) })).toEqual([
		{ name: "Google Chrome", path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" },
		{ name: "Microsoft Edge", path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" },
	]);

	const winFound = new Set(["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"]);
	expect(
		detectBrowsers({
			platform: "win32",
			env: { ProgramFiles: "C:\\Program Files" },
			exists: (p) => winFound.has(p),
		}),
	).toEqual([{ name: "Google Chrome", path: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" }]);

	const linuxFound = new Set(["/usr/bin/google-chrome", "/usr/local/bin/google-chrome-stable", "/usr/bin/chromium"]);
	expect(
		detectBrowsers({
			platform: "linux",
			env: { PATH: "/usr/bin:/usr/local/bin" },
			exists: (p) => linuxFound.has(p),
		}),
	).toEqual([
		{ name: "Google Chrome", path: "/usr/bin/google-chrome" },
		{ name: "Chromium", path: "/usr/bin/chromium" },
	]);
});
