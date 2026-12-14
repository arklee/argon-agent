import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserSettings, BrowserStatus } from "@argon/shared";
import { chromium } from "playwright-core";
import { afterEach, expect, it, vi } from "vitest";
import { ArgonSettingsStore } from "../settings.ts";
import { ensureChrome } from "./extension.ts";
import {
	acquireSharedBrowser,
	BrowserController,
	type BrowserProvider,
	browserStatus,
	defaultProfileDir,
	findChrome,
	launchCommand,
	ProfileBrowserProvider,
	parseEndpoint,
	resolveBrowserSettings,
} from "./index.ts";

afterEach(() => {
	vi.restoreAllMocks();
});

it.each<[BrowserSettings, string, boolean]>([
	[{}, "chrome", true],
	[{ provider: "profile" }, "chrome", true],
	[{ provider: "profile", headless: true }, "headless", true],
	[{ provider: "cdp", headless: true }, "chrome", false],
	[{ provider: "extension" }, "extension", true],
	[{ mode: "chrome", provider: "cdp", headless: true }, "chrome", true],
	[{ mode: "chrome", autoLaunch: false }, "chrome", false],
	[{ mode: "headless", provider: "extension" }, "headless", true],
])("resolves %j", (settings, mode, autoLaunch) => {
	expect(resolveBrowserSettings(settings)).toMatchObject({ mode, autoLaunch });
});
it("respects explicit settings before environment defaults", () => {
	const env = { ARGON_BROWSER_HEADLESS: "1", ARGON_BROWSER_CDP_URL: "localhost:8888" };
	expect(resolveBrowserSettings({}, env)).toMatchObject({ mode: "headless", cdpEndpoint: "localhost:8888" });
	expect(resolveBrowserSettings({ provider: "cdp", cdpEndpoint: "remote:9222" }, env)).toMatchObject({
		mode: "chrome",
		cdpEndpoint: "remote:9222",
	});
});

it("sanitizes settings and migrates only legacy mode edits", async () => {
	const dir = mkdtempSync(join(tmpdir(), "argon-modes-"));
	try {
		const store = new ArgonSettingsStore(dir);
		await store.update({
			browser: { mode: "wrong", autoLaunch: 1, provider: "profile" } as unknown as BrowserSettings,
		});
		expect(store.get().browser).toEqual({ provider: "profile" });
		for (const patch of [{ headless: true }, { provider: "cdp" as const }]) {
			await store.update({ browser: { mode: "extension", autoLaunch: false, provider: "profile" } });
			await store.update({ browser: { cdpEndpoint: " test:123 " } });
			expect(store.get().browser).toMatchObject({ mode: "extension", autoLaunch: false, cdpEndpoint: "test:123" });
			await store.update({ browser: patch });
			expect(store.get().browser).toMatchObject(patch);
			expect(store.get().browser).not.toHaveProperty("mode");
			expect(store.get().browser).not.toHaveProperty("autoLaunch");
		}
		// Whole-object writes: an old client resends the stored mode; the new UI resends unchanged legacy fields.
		await store.update({ browser: { mode: "chrome", autoLaunch: false, provider: "cdp" } });
		await store.update({ browser: { ...store.get().browser, provider: "profile", headless: true } });
		expect(store.get().browser).not.toHaveProperty("mode");
		await store.update({ browser: { provider: "cdp" } });
		await store.update({ browser: { ...store.get().browser, autoLaunch: true } });
		expect(store.get().browser).toMatchObject({ provider: "cdp", autoLaunch: true });
		await store.update({ browser: { ...store.get().browser, mode: "headless", provider: "profile" } });
		expect(store.get().browser).toMatchObject({ mode: "headless" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each([
	["localhost:9222", "http://localhost:9222", true],
	["http://127.0.0.1:9333/", "http://127.0.0.1:9333", true],
	["ws://[::1]:9333/devtools/browser/a", "http://[::1]:9333", true],
	["wss://remote/devtools/browser/b", "https://remote", false],
	["https://localhost.example:8888", "https://localhost.example:8888", false],
] as const)("normalizes %s", (input, base, local) => {
	expect(parseEndpoint(input)).toMatchObject({
		local,
		probeUrl: `${base}/json/version`,
		endpoint: input.startsWith("ws") ? input : base,
	});
});

it.each([
	["darwin", "/home/a/Applications/Chromium.app/Contents/MacOS/Chromium"],
	["linux", "/opt/bin/microsoft-edge"],
	["win32", "C:\\Apps\\Microsoft\\Edge\\Application\\msedge.exe"],
] as const)("detects and quotes for %s", (platform, path) => {
	const opts = {
		platform,
		home: "/home/a",
		env: { PATH: "/bin:/opt/bin", LOCALAPPDATA: "C:\\Apps" },
		exists: (candidate: string) => candidate === path || candidate === "custom",
	};
	expect(findChrome(undefined, opts)).toBe(path);
	expect(findChrome("custom", opts)).toBe("custom");
	expect(findChrome(undefined, { ...opts, exists: () => false })).toBeUndefined();
	expect(launchCommand(path, "9222", "My Profile", platform)).toBe(
		(platform === "win32" ? "& " : "") +
			'"' +
			path +
			'" --remote-debugging-port=9222 --user-data-dir="My Profile" --no-first-run --no-default-browser-check',
	);
});

const options = { profileDir: "test" };
const offline: BrowserStatus = {
	mode: "chrome",
	connected: false,
	autoLaunch: false,
	canLaunch: true,
	error: "Browser at localhost:9222 is not reachable.",
	launchCommand: "start chrome",
};
const online = { ...offline, connected: true };
function ui(answer?: string) {
	return { hasUI: true, ui: { select: vi.fn(async () => answer) } };
}
it("launches on request", async () => {
	const status = vi.fn().mockResolvedValueOnce(offline).mockResolvedValueOnce(online);
	const ctx = ui("Launch it for me");
	await ensureChrome(options, ctx, undefined, status);
	expect(status).toHaveBeenLastCalledWith(options, true);
	expect(ctx.ui.select).toHaveBeenCalledWith(
		expect.stringContaining("start chrome"),
		["Launch it for me", "I started it, retry", "Cancel"],
		expect.anything(),
	);
});
it("repeats manual retries without automatically launching again", async () => {
	const status = vi
		.fn()
		.mockResolvedValueOnce({ ...offline, autoLaunch: true })
		.mockRejectedValueOnce(new Error("locked"))
		.mockResolvedValueOnce(offline)
		.mockResolvedValueOnce(online);
	const ctx = ui("I started it, retry");
	await ensureChrome(options, ctx, undefined, status);
	expect(ctx.ui.select).toHaveBeenCalledTimes(2);
	expect(ctx.ui.select).toHaveBeenCalledWith(expect.stringContaining("locked"), expect.anything(), expect.anything());
	expect(status.mock.calls.filter((args) => args[1])).toHaveLength(1);
});
it.each(["Cancel", undefined])("declines %s", async (answer) => {
	const ctx = ui(answer);
	await expect(
		ensureChrome(options, ctx, undefined, vi.fn().mockResolvedValue({ ...offline, canLaunch: false })),
	).rejects.toThrow(/declined.*Do not retry/);
	expect(ctx.ui.select).toHaveBeenCalledWith(expect.anything(), ["I started it, retry", "Cancel"], expect.anything());
});
it("provides the command without UI", async () => {
	await expect(
		ensureChrome(options, { ...ui(), hasUI: false }, undefined, vi.fn().mockResolvedValue(offline)),
	).rejects.toThrow("start chrome");
});

it("only probes for status and skips launch when already connected", async () => {
	const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ Browser: "Chrome/143" }));
	const cfg = { cdpEndpoint: "remote:9222" };
	expect(await browserStatus("test", cfg, true)).toMatchObject({
		connected: true,
		browserVersion: "Chrome/143",
		canLaunch: false,
		launchCommand: undefined,
	});
	expect(fetch).toHaveBeenCalledWith("http://remote:9222/json/version", expect.anything());
	fetch.mockRejectedValue(new Error("offline"));
	await expect(browserStatus("test", cfg, true)).rejects.toThrow(/Remote/);
	expect(await browserStatus("test", { mode: "extension" })).toMatchObject({
		connected: false,
		error: expect.any(String),
	});
	await expect(browserStatus("test", { mode: "headless" }, true)).rejects.toThrow(/Chrome mode/);
});

it("explains profile locks", async () => {
	vi.spyOn(chromium, "launchPersistentContext").mockRejectedValue(new Error("SingletonLock"));
	await expect(new ProfileBrowserProvider().connect({ profileDir: tmpdir(), headless: true })).rejects.toThrow(
		/Close the visible Argon Chrome/,
	);
});

it("evicts disconnected browsers and isolates late releases from replacement leases", async () => {
	let disconnected!: () => void;
	const connect = vi.fn(async () => {
		const page = Object.assign(new EventEmitter(), { isClosed: () => false, waitForTimeout: async () => {} });
		const context = Object.assign(new EventEmitter(), { pages: () => [page] });
		const browser = Object.assign(new EventEmitter(), { contexts: () => [context] });
		disconnected = () => browser.emit("disconnected");
		return {
			kind: "profile" as const,
			context: context as never,
			browser: browser as never,
			description: "fake",
			close: vi.fn(async () => {}),
		};
	});
	const provider: BrowserProvider = { kind: "profile", connect };
	const connectOptions = { profileDir: defaultProfileDir("test"), headless: true };
	const controller = new BrowserController({ provider, connectOptions });
	const connected = async () => (await browserStatus("test", { mode: "headless" })).connected;
	await controller.wait(1);
	const stale = await acquireSharedBrowser(provider, connectOptions);
	expect(await connected()).toBe(true);
	disconnected();
	expect(await connected()).toBe(false);
	await controller.wait(1);
	await stale.close();
	expect(connect).toHaveBeenCalledTimes(2);
	expect(await connected()).toBe(true);
	await controller.close();
	expect(await connected()).toBe(false);
});
