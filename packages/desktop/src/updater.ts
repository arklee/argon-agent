import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { DesktopReleaseSource, DesktopUpdateState } from "@argon/shared";
import { updateAvailable } from "./runtime/model.ts";
import { RELEASE_DOWNLOAD_BASE } from "./runtime/package.ts";

export interface UpdatePreferences {
	autoCheck: boolean;
	source: DesktopReleaseSource;
}

interface RawReleaseAsset {
	name?: unknown;
	size?: unknown;
	browser_download_url?: unknown;
}

interface RawRelease {
	tag_name?: unknown;
	name?: unknown;
	body?: unknown;
	html_url?: unknown;
	draft?: unknown;
	prerelease?: unknown;
	assets?: unknown;
}

export interface ParsedRelease {
	version: string;
	tag: string;
	notes?: string;
	releaseUrl: string;
	asset?: {
		name: string;
		size: number;
		downloadUrl: string;
	};
}

const RELEASE_API_URL: Record<DesktopReleaseSource, string> = {
	github: "https://api.github.com/repos/arklee/argon-agent/releases/latest",
	cnb: "https://cnb.cool/ark1ee/argon/-/releases/latest",
};

const RELEASE_LIST_API_URL: Record<DesktopReleaseSource, string> = {
	github: "https://api.github.com/repos/arklee/argon-agent/releases?per_page=10",
	cnb: "https://cnb.cool/ark1ee/argon/-/releases?page=1&page_size=10",
};

const RELEASE_PAGE_URL: Record<DesktopReleaseSource, (tag: string) => string> = {
	github: (tag) => `https://github.com/arklee/argon-agent/releases/tag/${tag}`,
	cnb: (tag) => `https://cnb.cool/ark1ee/argon/-/releases/tag/${tag}`,
};

export function defaultReleaseSource(locale: string): DesktopReleaseSource {
	return locale.toLowerCase().startsWith("zh") ? "cnb" : "github";
}

export async function readUpdatePreferences(path: string, locale = "en"): Promise<UpdatePreferences> {
	const fallback: UpdatePreferences = {
		autoCheck: true,
		source: defaultReleaseSource(locale),
	};
	try {
		const parsed = JSON.parse(await readFile(path, "utf8"));
		if (!parsed || typeof parsed !== "object") return fallback;
		return {
			autoCheck: typeof parsed.autoCheck === "boolean" ? parsed.autoCheck : fallback.autoCheck,
			source: parsed.source === "github" || parsed.source === "cnb" ? parsed.source : fallback.source,
		};
	} catch (error) {
		if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return fallback;
	}
}

export async function writeUpdatePreferences(path: string, preferences: UpdatePreferences): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(preferences)}\n`, { mode: 0o600, flag: "wx" });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

/** Expected installer filename for the current desktop platform and architecture. */
export function expectedInstallerName(
	version: string,
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): string | undefined {
	if (platform === "darwin") return `Argon-${version}-mac-${arch}.dmg`;
	if (platform === "win32") return `Argon-${version}-win-${arch}.exe`;
	if (platform === "linux") return `Argon-${version}-linux-${arch}.AppImage`;
	return undefined;
}

function installerSuffix(platform: NodeJS.Platform, arch: string): string | undefined {
	if (platform === "darwin") return `-mac-${arch}.dmg`;
	if (platform === "win32") return `-win-${arch}.exe`;
	if (platform === "linux") return `-linux-${arch}.AppImage`;
	return undefined;
}

export function parseReleasePayload(
	raw: unknown,
	source: DesktopReleaseSource,
	platform: NodeJS.Platform = process.platform,
	arch: string = process.arch,
): ParsedRelease | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const release = raw as RawRelease;
	if (release.draft === true) return undefined;
	const tag = typeof release.tag_name === "string" ? release.tag_name.trim() : "";
	if (!tag) return undefined;
	const version = tag.startsWith("v") ? tag.slice(1) : tag;
	if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) return undefined;

	const expectedName = expectedInstallerName(version, platform, arch);
	const suffix = installerSuffix(platform, arch);
	const assets = Array.isArray(release.assets) ? (release.assets as RawReleaseAsset[]) : [];
	const matched = assets.find((item) => {
		if (!item || typeof item.name !== "string") return false;
		const name = basename(item.name);
		return name === expectedName || (suffix !== undefined && name.startsWith("Argon-") && name.endsWith(suffix));
	});

	let asset: ParsedRelease["asset"];
	if (
		matched &&
		typeof matched.name === "string" &&
		Number.isSafeInteger(matched.size) &&
		(matched.size as number) > 0
	) {
		const name = basename(matched.name);
		const downloadBase = RELEASE_DOWNLOAD_BASE[source](version);
		let downloadUrl = `${downloadBase}${name}`;
		if (typeof matched.browser_download_url === "string") {
			if (source === "cnb" && matched.browser_download_url.startsWith("/")) {
				downloadUrl = `https://cnb.cool${matched.browser_download_url}`;
			} else if (matched.browser_download_url.startsWith("https://")) {
				downloadUrl = matched.browser_download_url;
			}
		}
		asset = {
			name,
			size: matched.size as number,
			downloadUrl,
		};
	}

	const releaseUrl =
		source === "github" && typeof release.html_url === "string" && release.html_url.startsWith("https://")
			? release.html_url
			: RELEASE_PAGE_URL[source](tag);
	const notes = typeof release.body === "string" && release.body.trim() ? release.body.trim() : undefined;
	return {
		version,
		tag,
		notes,
		releaseUrl,
		asset,
	};
}

export async function createUpdateManager(options: {
	currentVersion: string;
	preferencesPath: string;
	downloadsDir: () => string;
	locale?: string;
	platform?: NodeJS.Platform;
	arch?: string;
	fetch: (url: string, init?: RequestInit) => Promise<Response>;
	openPath: (path: string) => Promise<string>;
	showItemInFolder: (path: string) => void;
	emit: (state: DesktopUpdateState) => void;
}) {
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	let prefs = await readUpdatePreferences(options.preferencesPath, options.locale);
	let latestRelease: ParsedRelease | undefined;
	let activeCheck: Promise<DesktopUpdateState> | undefined;
	let activeDownload: Promise<DesktopUpdateState> | undefined;

	let state: DesktopUpdateState = {
		currentVersion: options.currentVersion,
		autoCheck: prefs.autoCheck,
		source: prefs.source,
		status: "idle",
	};

	function updateState(patch: Partial<DesktopUpdateState>): DesktopUpdateState {
		state = {
			...state,
			...patch,
			currentVersion: options.currentVersion,
			autoCheck: prefs.autoCheck,
			source: prefs.source,
		};
		options.emit(state);
		return state;
	}

	async function fetchLatestRelease(source: DesktopReleaseSource): Promise<ParsedRelease | undefined> {
		const headers: Record<string, string> = {
			Accept: "application/json",
			"User-Agent": `Argon-Desktop/${options.currentVersion}`,
		};
		const response = await options.fetch(RELEASE_API_URL[source], { headers });
		if (response.status === 404) {
			const listRes = await options.fetch(RELEASE_LIST_API_URL[source], { headers });
			if (listRes.status === 404) return undefined;
			if (!listRes.ok) throw new Error(`Update check failed (${listRes.status})`);
			const list = (await listRes.json()) as unknown;
			if (!Array.isArray(list)) return undefined;
			for (const entry of list) {
				if (entry && typeof entry === "object" && (entry as RawRelease).prerelease === true) continue;
				const parsed = parseReleasePayload(entry, source, platform, arch);
				if (parsed) return parsed;
			}
			return undefined;
		}
		if (!response.ok) throw new Error(`Update check failed (${response.status})`);
		return parseReleasePayload(await response.json(), source, platform, arch);
	}

	async function check(): Promise<DesktopUpdateState> {
		if (activeCheck) return activeCheck;
		if (activeDownload) return state;
		const run = (async () => {
			const source = prefs.source;
			updateState({
				status: "checking",
				message: undefined,
			});
			try {
				const release = await fetchLatestRelease(source);
				const checkedAt = Date.now();
				if (!release || !updateAvailable(release.version, options.currentVersion)) {
					latestRelease = undefined;
					return updateState({
						status: "up-to-date",
						latestVersion: options.currentVersion,
						releaseNotes: undefined,
						releaseUrl: undefined,
						asset: undefined,
						done: undefined,
						total: undefined,
						downloadedPath: undefined,
						checkedAt,
						message: undefined,
					});
				}
				latestRelease = release;
				let alreadyDownloadedPath: string | undefined;
				if (release.asset) {
					const target = join(options.downloadsDir(), basename(release.asset.name));
					try {
						const info = await stat(target);
						if (info.isFile() && info.size === release.asset.size) alreadyDownloadedPath = target;
					} catch {
						// Not downloaded yet.
					}
				}
				return updateState({
					status: alreadyDownloadedPath ? "downloaded" : "available",
					latestVersion: release.version,
					releaseNotes: release.notes,
					releaseUrl: release.releaseUrl,
					asset: release.asset ? { name: release.asset.name, size: release.asset.size } : undefined,
					done: alreadyDownloadedPath && release.asset ? release.asset.size : undefined,
					total: alreadyDownloadedPath && release.asset ? release.asset.size : undefined,
					downloadedPath: alreadyDownloadedPath,
					checkedAt,
					message: undefined,
				});
			} catch (error) {
				return updateState({
					status: "failed",
					checkedAt: Date.now(),
					message: safeUpdateMessage(error),
				});
			} finally {
				activeCheck = undefined;
			}
		})();
		activeCheck = run;
		return run;
	}

	async function download(): Promise<DesktopUpdateState> {
		if (activeDownload) return activeDownload;
		if (!latestRelease?.asset) throw new Error("No update package available for this platform");
		const asset = latestRelease.asset;
		const run = (async () => {
			const dir = options.downloadsDir();
			const target = join(dir, basename(asset.name));
			const part = `${target}.part`;
			updateState({
				status: "downloading",
				done: 0,
				total: asset.size,
				downloadedPath: undefined,
				message: undefined,
			});
			try {
				await mkdir(dir, { recursive: true });
				try {
					const existing = await stat(target);
					if (existing.isFile() && existing.size === asset.size) {
						return updateState({
							status: "downloaded",
							done: asset.size,
							total: asset.size,
							downloadedPath: target,
							message: undefined,
						});
					}
				} catch {
					// Proceed with download.
				}
				const response = await options.fetch(asset.downloadUrl);
				if (!response.ok || !response.body) throw new Error(`Installer download failed (${response.status})`);
				let bytes = 0;
				let lastEmit = 0;
				await pipeline(
					Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
					new Transform({
						transform(chunk: Buffer, _encoding, callback) {
							bytes += chunk.length;
							if (bytes > asset.size) {
								callback(new Error("Installer download exceeds expected size"));
								return;
							}
							const now = Date.now();
							if (now - lastEmit >= 100) {
								lastEmit = now;
								updateState({
									status: "downloading",
									done: bytes,
									total: asset.size,
								});
							}
							callback(null, chunk);
						},
					}),
					createWriteStream(part),
				);
				if (bytes !== asset.size) throw new Error("Installer download size mismatch");
				await rename(part, target);
				return updateState({
					status: "downloaded",
					done: asset.size,
					total: asset.size,
					downloadedPath: target,
					message: undefined,
				});
			} catch (error) {
				await rm(part, { force: true });
				return updateState({
					status: "failed",
					done: undefined,
					total: undefined,
					message: safeUpdateMessage(error),
				});
			} finally {
				activeDownload = undefined;
			}
		})();
		activeDownload = run;
		return run;
	}

	return {
		get: () => state,
		source: () => prefs.source,
		autoCheck: () => prefs.autoCheck,
		async setPreferences(patch: { autoCheck?: boolean; source?: DesktopReleaseSource }): Promise<DesktopUpdateState> {
			const nextSource = patch.source === "github" || patch.source === "cnb" ? patch.source : prefs.source;
			const nextAutoCheck = typeof patch.autoCheck === "boolean" ? patch.autoCheck : prefs.autoCheck;
			const sourceChanged = nextSource !== prefs.source;
			prefs = { autoCheck: nextAutoCheck, source: nextSource };
			await writeUpdatePreferences(options.preferencesPath, prefs);
			if (sourceChanged && latestRelease) {
				const base = RELEASE_DOWNLOAD_BASE[nextSource](latestRelease.version);
				latestRelease = {
					...latestRelease,
					releaseUrl: RELEASE_PAGE_URL[nextSource](latestRelease.tag),
					asset: latestRelease.asset
						? {
								...latestRelease.asset,
								downloadUrl: `${base}${latestRelease.asset.name}`,
							}
						: undefined,
				};
				return updateState({
					releaseUrl: latestRelease.releaseUrl,
				});
			}
			return updateState({});
		},
		check,
		download,
		async openInstaller(): Promise<void> {
			const path = state.downloadedPath;
			if (!path) throw new Error("No downloaded installer found");
			const err = await options.openPath(path);
			if (err) throw new Error(err);
		},
		async revealInstaller(): Promise<void> {
			const path = state.downloadedPath;
			if (!path) throw new Error("No downloaded installer found");
			options.showItemInFolder(path);
		},
	};
}

function safeUpdateMessage(error: unknown): string {
	const message = error instanceof Error ? error.message : "";
	if (
		/^(Update check failed \(\d+\)|Installer download failed \(\d+\)|Installer download exceeds expected size|Installer download size mismatch|No update package available for this platform|No downloaded installer found)$/.test(
			message,
		)
	) {
		return message;
	}
	return "Could not check or download update";
}
