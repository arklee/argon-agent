import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { cnbApiRequest, ensureCnbRelease, uploadCnbReleaseAsset } from "../../../scripts/cnb-release.mjs";
import {
	autoUpdateManifestName,
	createUpdateManager,
	defaultReleaseSource,
	expectedInstallerName,
	parseReleasePayload,
	readUpdatePreferences,
} from "../src/updater.ts";

const dirs: string[] = [];
it("uses the official CNB API origin with Bearer authentication", async () => {
	const fetch = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
	await cnbApiRequest("/ark1ee/argon/-/releases", { token: "test-token", fetch });
	expect(fetch).toHaveBeenCalledWith(
		"https://api.cnb.cool/ark1ee/argon/-/releases",
		expect.objectContaining({
			headers: expect.objectContaining({ Authorization: "Bearer test-token", Accept: "application/json" }),
		}),
	);
});

afterEach(async () => {
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function directory() {
	const dir = await mkdtemp(join(tmpdir(), "argon-updater-"));
	dirs.push(dir);
	return dir;
}

it("selects default release source by locale and persists preferences", async () => {
	expect(defaultReleaseSource("zh-CN")).toBe("cnb");
	expect(defaultReleaseSource("zh")).toBe("cnb");
	expect(defaultReleaseSource("en-US")).toBe("github");

	const root = await directory();
	const prefsPath = join(root, "updates.json");
	expect(await readUpdatePreferences(prefsPath, "zh-CN")).toEqual({ autoCheck: true, source: "cnb" });
});

it("parses GitHub and CNB release payloads and matches platform installers", () => {
	const payload = {
		tag_name: "v0.2.0",
		body: "New features",
		html_url: "https://github.com/arklee/argon-agent/releases/tag/v0.2.0",
		assets: [
			{
				name: "Argon-0.2.0-mac-arm64.dmg",
				size: 1234,
				browser_download_url: "/ark1ee/argon/-/releases/download/v0.2.0/Argon-0.2.0-mac-arm64.dmg",
			},
			{
				name: "Argon-0.2.0-win-x64.exe",
				size: 5678,
				browser_download_url: "https://github.com/arklee/argon-agent/releases/download/v0.2.0/Argon-0.2.0-win-x64.exe",
			},
		],
	};

	const cnbMac = parseReleasePayload(payload, "cnb", "darwin", "arm64");
	expect(cnbMac).toEqual({
		version: "0.2.0",
		tag: "v0.2.0",
		notes: "New features",
		releaseUrl: "https://cnb.cool/ark1ee/argon/-/releases/tag/v0.2.0",
		asset: {
			name: "Argon-0.2.0-mac-arm64.dmg",
			size: 1234,
			downloadUrl: "https://cnb.cool/ark1ee/argon/-/releases/download/v0.2.0/Argon-0.2.0-mac-arm64.dmg",
		},
	});

	const ghWin = parseReleasePayload(payload, "github", "win32", "x64");
	expect(ghWin?.asset?.downloadUrl).toBe(
		"https://github.com/arklee/argon-agent/releases/download/v0.2.0/Argon-0.2.0-win-x64.exe",
	);
	expect(expectedInstallerName("0.2.0", "darwin", "arm64")).toBe("Argon-0.2.0-mac-arm64.dmg");
	expect(expectedInstallerName("0.2.0", "win32", "x64")).toBe("Argon-0.2.0-win-x64.exe");
});

it("checks for updates, downloads installer to downloads directory, and opens or reveals it", async () => {
	const root = await directory();
	const downloads = join(root, "downloads");
	const prefsPath = join(root, "updates.json");
	const binary = Buffer.from("fake-dmg-content");
	const states: string[] = [];
	const opened: string[] = [];
	const revealed: string[] = [];

	const fetchMock = vi.fn(async (url: string) => {
		if (url.endsWith("/releases/latest")) {
			return new Response(
				JSON.stringify({
					tag_name: "v0.2.0",
					body: "Release 0.2.0",
					assets: [
						{
							name: "Argon-0.2.0-mac-arm64.dmg",
							size: binary.length,
							browser_download_url: "/ark1ee/argon/-/releases/download/v0.2.0/Argon-0.2.0-mac-arm64.dmg",
						},
					],
				}),
				{ status: 200 },
			);
		}
		if (url.endsWith("Argon-0.2.0-mac-arm64.dmg")) {
			return new Response(binary, { status: 200 });
		}
		return new Response("Not Found", { status: 404 });
	});

	const manager = await createUpdateManager({
		currentVersion: "0.1.9",
		preferencesPath: prefsPath,
		downloadsDir: () => downloads,
		locale: "zh-CN",
		platform: "darwin",
		arch: "arm64",
		fetch: fetchMock,
		openPath: async (p) => {
			opened.push(p);
			return "";
		},
		showItemInFolder: (p) => revealed.push(p),
		emit: (s) => states.push(s.status),
	});

	const checked = await manager.check();
	expect(checked.status).toBe("available");
	expect(checked.latestVersion).toBe("0.2.0");
	expect(checked.source).toBe("cnb");

	const downloaded = await manager.download();
	expect(downloaded.status).toBe("downloaded");
	expect(downloaded.downloadedPath).toBe(join(downloads, "Argon-0.2.0-mac-arm64.dmg"));
	expect(await readFile(downloaded.downloadedPath!)).toEqual(binary);

	await manager.openInstaller();
	expect(opened).toEqual([join(downloads, "Argon-0.2.0-mac-arm64.dmg")]);
	await manager.revealInstaller();
	expect(revealed).toEqual([join(downloads, "Argon-0.2.0-mac-arm64.dmg")]);

	await manager.setPreferences({ autoCheck: false, source: "github" });
	expect(await readUpdatePreferences(prefsPath)).toEqual({ autoCheck: false, source: "github" });
});

it("falls back to release list on 404 from /releases/latest and reports up-to-date when empty", async () => {
	const root = await directory();
	const manager = await createUpdateManager({
		currentVersion: "0.1.9",
		preferencesPath: join(root, "updates.json"),
		downloadsDir: () => root,
		locale: "zh-CN",
		fetch: async (url) => {
			if (url.includes("/releases/latest")) return new Response("{}", { status: 404 });
			return new Response("[]", { status: 200 });
		},
		openPath: async () => "",
		showItemInFolder: () => {},
		emit: () => {},
	});
	const res = await manager.check();
	expect(res.status).toBe("up-to-date");
});

it("creates CNB release and performs 3-step asset upload", async () => {
	const root = await directory();
	const assetPath = join(root, "Argon-0.1.9-win-x64.exe");
	await writeFile(assetPath, "installer-bytes");
	const calls: { url: string; method: string }[] = [];

	const fakeFetch: typeof globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const method = init?.method ?? "GET";
		calls.push({ url, method });
		if (url.endsWith("/-/releases/tags/v0.1.9") && method === "GET") {
			return new Response('{"errcode":404}', { status: 404 });
		}
		if (url.endsWith("/-/releases") && method === "POST") {
			return new Response(JSON.stringify({ id: "rel-123", tag_name: "v0.1.9" }), { status: 201 });
		}
		if (url.endsWith("/-/releases/rel-123/asset-upload-url") && method === "POST") {
			return new Response(
				JSON.stringify({
					upload_url: "https://cos.cnb.cool/upload/123",
					verify_url: "https://api.cnb.cool/ark1ee/argon/-/releases/rel-123/asset-upload-confirmation/tok/path",
				}),
				{ status: 201 },
			);
		}
		if (url === "https://cos.cnb.cool/upload/123" && method === "PUT") {
			return new Response("", { status: 200 });
		}
		if (url.includes("/asset-upload-confirmation/tok/path") && method === "POST") {
			return new Response("{}", { status: 200 });
		}
		return new Response("unexpected", { status: 500 });
	}) as typeof globalThis.fetch;

	const release = await ensureCnbRelease({
		repo: "ark1ee/argon",
		token: "test-token",
		tag: "v0.1.9",
		title: "v0.1.9",
		body: "notes",
		prerelease: false,
		fetch: fakeFetch,
	});
	expect(release.id).toBe("rel-123");

	await uploadCnbReleaseAsset({
		repo: "ark1ee/argon",
		token: "test-token",
		releaseId: release.id,
		filePath: assetPath,
		fetch: fakeFetch,
	});

	expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
		"GET https://api.cnb.cool/ark1ee/argon/-/releases/tags/v0.1.9",
		"POST https://api.cnb.cool/ark1ee/argon/-/releases",
		"POST https://api.cnb.cool/ark1ee/argon/-/releases/rel-123/asset-upload-url",
		"PUT https://cos.cnb.cool/upload/123",
		"POST https://api.cnb.cool/ark1ee/argon/-/releases/rel-123/asset-upload-confirmation/tok/path?ttl=0",
	]);
});

it("uses native auto-updater when release includes latest-mac.yml and calls quitAndInstall", async () => {
	const root = await directory();
	const prefsPath = join(root, "updates.json");
	const feedUrls: string[] = [];
	const quitAndInstall = vi.fn(async () => {});
	const nativeUpdater = {
		setFeedUrl: (url: string) => {
			feedUrls.push(url);
		},
		checkForUpdates: vi.fn(async () => {}),
		downloadUpdate: vi.fn(async (onProgress: (done: number, total: number) => void) => {
			onProgress(500, 1000);
			onProgress(1000, 1000);
		}),
		quitAndInstall,
	};

	const manager = await createUpdateManager({
		currentVersion: "0.1.18",
		preferencesPath: prefsPath,
		downloadsDir: () => root,
		locale: "zh-CN",
		platform: "darwin",
		arch: "arm64",
		nativeUpdater,
		fetch: async () =>
			new Response(
				JSON.stringify({
					tag_name: "v0.1.19",
					body: "Signed auto-update release",
					assets: [
						{ name: "Argon-0.1.19-mac-arm64.dmg", size: 2000 },
						{ name: "Argon-0.1.19-mac-arm64.zip", size: 1000 },
						{ name: "latest-mac.yml", size: 256 },
					],
				}),
				{ status: 200 },
			),
		openPath: async () => "",
		showItemInFolder: () => {},
		emit: () => {},
	});

	const checked = await manager.check();
	expect(checked.status).toBe("available");
	expect(checked.mode).toBe("auto");
	expect(checked.asset).toEqual({ name: "Argon-0.1.19-mac-arm64.zip", size: 1000 });

	const downloaded = await manager.download();
	expect(downloaded.status).toBe("downloaded");
	expect(downloaded.mode).toBe("auto");
	expect(feedUrls).toEqual(["https://cnb.cool/ark1ee/argon/-/releases/download/v0.1.19/"]);
	expect(nativeUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
	expect(nativeUpdater.downloadUpdate).toHaveBeenCalledTimes(1);

	await manager.installAndRestart();
	expect(quitAndInstall).toHaveBeenCalledTimes(1);
});

it("falls back to manual installer download when running from a read-only macOS location", async () => {
	const root = await directory();
	const manager = await createUpdateManager({
		currentVersion: "0.1.18",
		preferencesPath: join(root, "updates.json"),
		downloadsDir: () => root,
		locale: "en-US",
		platform: "darwin",
		arch: "arm64",
		readOnlyLocation: true,
		nativeUpdater: {
			setFeedUrl: () => {},
			checkForUpdates: async () => {},
			downloadUpdate: async () => {},
			quitAndInstall: async () => {},
		},
		fetch: async () =>
			new Response(
				JSON.stringify({
					tag_name: "v0.1.19",
					assets: [
						{ name: "Argon-0.1.19-mac-arm64.dmg", size: 2000 },
						{ name: "Argon-0.1.19-mac-arm64.zip", size: 1000 },
						{ name: "latest-mac.yml", size: 256 },
					],
				}),
				{ status: 200 },
			),
		openPath: async () => "",
		showItemInFolder: () => {},
		emit: () => {},
	});

	const checked = await manager.check();
	expect(checked.status).toBe("available");
	expect(checked.mode).toBe("manual");
	expect(checked.readOnlyLocation).toBe(true);
	expect(checked.asset).toEqual({ name: "Argon-0.1.19-mac-arm64.dmg", size: 2000 });
});

it("uses native auto-updater when release includes manifest and invokes quitAndInstall", async () => {
	const root = await directory();
	const feedUrls: string[] = [];
	const quitCalls: number[] = [];
	const nativeUpdater = {
		setFeedUrl: (url: string) => feedUrls.push(url),
		checkForUpdates: vi.fn(async () => {}),
		downloadUpdate: vi.fn(async (onProgress: (done: number, total: number) => void) => {
			onProgress(500, 1000);
			onProgress(1000, 1000);
		}),
		quitAndInstall: vi.fn(async () => {
			quitCalls.push(1);
		}),
	};

	const manager = await createUpdateManager({
		currentVersion: "0.1.18",
		preferencesPath: join(root, "updates.json"),
		downloadsDir: () => join(root, "downloads"),
		locale: "zh-CN",
		platform: "darwin",
		arch: "arm64",
		nativeUpdater,
		fetch: async () =>
			new Response(
				JSON.stringify({
					tag_name: "v0.1.19",
					body: "Auto update release",
					assets: [
						{ name: "latest-mac.yml", size: 300 },
						{ name: "Argon-0.1.19-mac-arm64.zip", size: 1000 },
						{ name: "Argon-0.1.19-mac-arm64.dmg", size: 1200 },
					],
				}),
				{ status: 200 },
			),
		openPath: async () => "",
		showItemInFolder: () => {},
		emit: () => {},
	});

	const checked = await manager.check();
	expect(checked.status).toBe("available");
	expect(checked.mode).toBe("auto");
	expect(checked.asset).toEqual({ name: "Argon-0.1.19-mac-arm64.zip", size: 1000 });

	const downloaded = await manager.download();
	expect(downloaded.status).toBe("downloaded");
	expect(downloaded.mode).toBe("auto");
	expect(feedUrls).toEqual(["https://cnb.cool/ark1ee/argon/-/releases/download/v0.1.19/"]);
	expect(nativeUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
	expect(nativeUpdater.downloadUpdate).toHaveBeenCalledTimes(1);

	await manager.installAndRestart();
	expect(quitCalls).toEqual([1]);
});

it("falls back to manual mode when running from a read-only location on macOS", async () => {
	const root = await directory();
	const nativeUpdater = {
		setFeedUrl: vi.fn(),
		checkForUpdates: vi.fn(async () => {}),
		downloadUpdate: vi.fn(async () => {}),
		quitAndInstall: vi.fn(async () => {}),
	};

	const manager = await createUpdateManager({
		currentVersion: "0.1.18",
		preferencesPath: join(root, "updates.json"),
		downloadsDir: () => join(root, "downloads"),
		locale: "en-US",
		platform: "darwin",
		arch: "arm64",
		readOnlyLocation: true,
		nativeUpdater,
		fetch: async () =>
			new Response(
				JSON.stringify({
					tag_name: "v0.1.19",
					assets: [
						{ name: "latest-mac.yml", size: 300 },
						{ name: "Argon-0.1.19-mac-arm64.zip", size: 1000 },
						{ name: "Argon-0.1.19-mac-arm64.dmg", size: 1200 },
					],
				}),
				{ status: 200 },
			),
		openPath: async () => "",
		showItemInFolder: () => {},
		emit: () => {},
	});

	const checked = await manager.check();
	expect(checked.status).toBe("available");
	expect(checked.mode).toBe("manual");
	expect(checked.readOnlyLocation).toBe(true);
	expect(checked.asset).toEqual({ name: "Argon-0.1.19-mac-arm64.dmg", size: 1200 });
	await expect(manager.installAndRestart()).rejects.toThrow("No downloaded auto-update ready to install");
});

it("uses native auto-updater when release includes update manifest and installs on restart", async () => {
	const root = await directory();
	const feedUrls: string[] = [];
	const checkForUpdates = vi.fn(async () => {});
	const downloadUpdate = vi.fn(async (onProgress: (done: number, total: number) => void) => {
		onProgress(512, 1024);
		onProgress(1024, 1024);
	});
	const quitAndInstall = vi.fn(async () => {});

	const manager = await createUpdateManager({
		currentVersion: "0.1.18",
		preferencesPath: join(root, "updates.json"),
		downloadsDir: () => root,
		locale: "zh-CN",
		platform: "darwin",
		arch: "arm64",
		nativeUpdater: {
			setFeedUrl: (url) => feedUrls.push(url),
			checkForUpdates,
			downloadUpdate,
			quitAndInstall,
		},
		fetch: async () =>
			new Response(
				JSON.stringify({
					tag_name: "v0.1.19",
					body: "Signed release",
					assets: [
						{ name: "latest-mac.yml", size: 320 },
						{ name: "Argon-0.1.19-mac-arm64.zip", size: 1024 },
						{ name: "Argon-0.1.19-mac-arm64.dmg", size: 2048 },
					],
				}),
				{ status: 200 },
			),
		openPath: async () => "",
		showItemInFolder: () => {},
		emit: () => {},
	});

	const checked = await manager.check();
	expect(checked.status).toBe("available");
	expect(checked.mode).toBe("auto");
	expect(checked.asset).toEqual({ name: "Argon-0.1.19-mac-arm64.zip", size: 1024 });

	const downloaded = await manager.download();
	expect(downloaded.status).toBe("downloaded");
	expect(downloaded.mode).toBe("auto");
	expect(feedUrls).toEqual(["https://cnb.cool/ark1ee/argon/-/releases/download/v0.1.19/"]);
	expect(checkForUpdates).toHaveBeenCalledTimes(1);
	expect(downloadUpdate).toHaveBeenCalledTimes(1);

	await manager.installAndRestart();
	expect(quitAndInstall).toHaveBeenCalledTimes(1);
});

it("falls back to manual mode when running from a read-only macOS location", async () => {
	const root = await directory();
	const manager = await createUpdateManager({
		currentVersion: "0.1.18",
		preferencesPath: join(root, "updates.json"),
		downloadsDir: () => root,
		locale: "en-US",
		platform: "darwin",
		arch: "arm64",
		readOnlyLocation: true,
		nativeUpdater: {
			setFeedUrl: () => {},
			checkForUpdates: async () => {},
			downloadUpdate: async () => {},
			quitAndInstall: async () => {},
		},
		fetch: async () =>
			new Response(
				JSON.stringify({
					tag_name: "v0.1.19",
					assets: [
						{ name: "latest-mac.yml", size: 320 },
						{ name: "Argon-0.1.19-mac-arm64.zip", size: 1024 },
						{ name: "Argon-0.1.19-mac-arm64.dmg", size: 2048 },
					],
				}),
				{ status: 200 },
			),
		openPath: async () => "",
		showItemInFolder: () => {},
		emit: () => {},
	});

	const checked = await manager.check();
	expect(checked.status).toBe("available");
	expect(checked.mode).toBe("manual");
	expect(checked.readOnlyLocation).toBe(true);
	expect(checked.asset).toEqual({ name: "Argon-0.1.19-mac-arm64.dmg", size: 2048 });
});

it("periodic update checks respect cooldown, autoCheck, and active update states", async () => {
	vi.useFakeTimers();
	try {
		const root = await directory();
		let returnTag = "v0.1.18";
		const fetchSpy = vi.fn(
			async () =>
				new Response(
					JSON.stringify({
						tag_name: returnTag,
						assets: [{ name: "Argon-0.1.18-mac-arm64.dmg", size: 2048 }],
					}),
					{ status: 200 },
				),
		);
		const manager = await createUpdateManager({
			currentVersion: "0.1.18",
			preferencesPath: join(root, "updates.json"),
			downloadsDir: () => root,
			locale: "en-US",
			platform: "darwin",
			arch: "arm64",
			fetch: fetchSpy,
			openPath: async () => "",
			showItemInFolder: () => {},
			emit: () => {},
		});

		const stop = manager.startPeriodicChecks({
			tickMs: 30 * 60 * 1000,
			intervalMs: 4 * 60 * 60 * 1000,
		});

		// First tick checks because no check has happened yet.
		await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
		await vi.waitFor(() => expect(manager.get().status).toBe("up-to-date"));
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		// Within 4h cooldown: subsequent ticks do not check again.
		await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		// Disable autoCheck: even past cooldown it skips.
		await manager.setPreferences({ autoCheck: false });
		await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
		expect(fetchSpy).toHaveBeenCalledTimes(1);

		// Re-enable autoCheck: next tick checks and finds a new release.
		returnTag = "v0.1.19";
		await manager.setPreferences({ autoCheck: true });
		await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
		await vi.waitFor(() => expect(manager.get().status).toBe("available"));
		expect(fetchSpy).toHaveBeenCalledTimes(2);

		// Once available, periodic checks stop polling even after cooldown.
		await vi.advanceTimersByTimeAsync(5 * 60 * 60 * 1000);
		expect(fetchSpy).toHaveBeenCalledTimes(2);

		stop();
	} finally {
		vi.useRealTimers();
	}
});

it("selects the Linux package matching the installation", () => {
	const assets = ["AppImage", "deb", "pkg.tar.zst"].map((ext) => ({ name: `Argon-0.2.0-linux-x64.${ext}`, size: 10 }));
	const payload = { tag_name: "v0.2.0", assets };
	for (const [kind, ext] of [
		["appimage", "AppImage"],
		["deb", "deb"],
		["pacman", "pkg.tar.zst"],
	] as const) {
		expect(expectedInstallerName("0.2.0", "linux", "x64", kind)).toBe(`Argon-0.2.0-linux-x64.${ext}`);
		expect(parseReleasePayload(payload, "github", "linux", "x64", kind)?.asset?.name).toBe(
			`Argon-0.2.0-linux-x64.${ext}`,
		);
	}
});

it("resolves auto-update manifests and assets for linux-arm64 and win32-arm64", () => {
	expect(autoUpdateManifestName("linux", "x64")).toBe("latest-linux.yml");
	expect(autoUpdateManifestName("linux", "arm64")).toBe("latest-linux-arm64.yml");
	expect(autoUpdateManifestName("win32", "arm64")).toBe("latest.yml");

	const linuxPayload = {
		tag_name: "v0.2.0",
		assets: [
			{ name: "latest-linux-arm64.yml", size: 200 },
			{ name: "Argon-0.2.0-linux-arm64.AppImage", size: 1000 },
			{ name: "Argon-0.2.0-linux-arm64.deb", size: 900 },
		],
	};
	const linuxArm = parseReleasePayload(linuxPayload, "github", "linux", "arm64", "appimage");
	expect(linuxArm?.hasAutoUpdateManifest).toBe(true);
	expect(linuxArm?.autoUpdateAsset).toEqual({ name: "Argon-0.2.0-linux-arm64.AppImage", size: 1000 });
	expect(linuxArm?.asset?.name).toBe("Argon-0.2.0-linux-arm64.AppImage");
	expect(parseReleasePayload(linuxPayload, "github", "linux", "arm64", "deb")?.asset?.name).toBe(
		"Argon-0.2.0-linux-arm64.deb",
	);

	const winPayload = {
		tag_name: "v0.2.0",
		assets: [
			{ name: "latest.yml", size: 300 },
			{ name: "Argon-0.2.0-win-x64.exe", size: 2000 },
			{ name: "Argon-0.2.0-win-arm64.exe", size: 2100 },
		],
	};
	const winArm = parseReleasePayload(winPayload, "github", "win32", "arm64");
	expect(winArm?.hasAutoUpdateManifest).toBe(true);
	expect(winArm?.autoUpdateAsset).toEqual({ name: "Argon-0.2.0-win-arm64.exe", size: 2100 });
	expect(winArm?.asset?.name).toBe("Argon-0.2.0-win-arm64.exe");
});
