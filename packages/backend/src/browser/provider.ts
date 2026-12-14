import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { BrowserSettings, BrowserStatus } from "@argon/shared";
import { type Browser, type BrowserContext, chromium } from "playwright-core";
import { chromeStatus, parseEndpoint, resolveBrowserSettings } from "./chrome.ts";
import { findChrome, resolveChrome } from "./chrome-path.ts";

export type BrowserProviderKind = "profile" | "cdp" | "extension";

export interface BrowserConnection {
	readonly kind: BrowserProviderKind;
	readonly context: BrowserContext;
	readonly browser?: Browser;
	readonly cdpEndpoint?: string;
	readonly description: string;
	close(): Promise<void>;
}

export interface BrowserConnectOptions {
	/** Directory for Argon's persistent browser profile (used by `profile` provider). */
	profileDir: string;
	/** Legacy option for callers selecting a persistent headless profile. */
	headless?: boolean;
	autoLaunch?: boolean;
	prepareChrome?: () => Promise<void>;
	/** Optional explicit browser executable path. */
	executablePath?: string;
	/** Optional CDP HTTP/WS endpoint; defaults to ARGON_BROWSER_CDP_URL or http://127.0.0.1:9222. */
	cdpEndpoint?: string;
	/** Abort signal for cancelling launch/connect. */
	signal?: AbortSignal;
}

export interface BrowserProvider {
	readonly kind: BrowserProviderKind;
	connect(options: BrowserConnectOptions): Promise<BrowserConnection>;
}

/**
 * Launches system Chrome (or Edge / custom executable) with an isolated persistent profile.
 * Keeps login state across sessions without exposing the user's main browser debugging port.
 */
export class ProfileBrowserProvider implements BrowserProvider {
	readonly kind = "profile" as const;

	async connect(options: BrowserConnectOptions): Promise<BrowserConnection> {
		mkdirSync(options.profileDir, { recursive: true });
		const executablePath = options.executablePath ?? process.env.ARGON_BROWSER_EXECUTABLE ?? findChrome();
		let context: BrowserContext;
		try {
			context = await chromium.launchPersistentContext(options.profileDir, {
				headless: true,
				viewport: null,
				args: ["--no-first-run", "--no-default-browser-check"],
				...(executablePath ? { executablePath } : { channel: "chrome" }),
			});
		} catch (error) {
			if (/SingletonLock|ProcessSingleton|user data directory is already in use|profile.*in use/i.test(String(error))) {
				throw new Error("Browser profile is in use. Close the visible Argon Chrome window first.", { cause: error });
			}
			throw error;
		}
		return {
			kind: this.kind,
			context,
			browser: context.browser() ?? undefined,
			description: `Persistent browser profile (${options.profileDir})`,
			async close() {
				await context.close();
			},
		};
	}
}

function resolveCdpEndpoint(options: BrowserConnectOptions): string {
	return parseEndpoint(resolveBrowserSettings(options, process.env).cdpEndpoint).endpoint;
}

/**
 * Attaches to an already-running Chromium browser via CDP.
 * Closing the connection detaches without terminating the user's browser.
 */
export class CdpBrowserProvider implements BrowserProvider {
	readonly kind = "cdp" as const;

	async connect(options: BrowserConnectOptions): Promise<BrowserConnection> {
		if (!options.prepareChrome) {
			const status = await chromeStatus(options, options.autoLaunch ?? false);
			if (!status.connected) throw new Error(status.error);
		}
		const endpoint = resolveCdpEndpoint(options);
		const browser: Browser = await chromium.connectOverCDP(endpoint);
		const context = browser.contexts()[0] ?? (await browser.newContext());
		return {
			kind: this.kind,
			context,
			browser,
			cdpEndpoint: endpoint,
			description: `CDP browser (${endpoint})`,
			async close() {
				await browser.close();
			},
		};
	}
}

/**
 * Reserved interface for the future Chrome Extension bridge.
 *
 * When implemented, the extension will attach to user-selected tabs via `chrome.debugger`
 * and relay CDP messages over Native Messaging or an authenticated local WebSocket so
 * `playwright-core` (or a direct adapter) can drive the user's existing browser without
 * opening port 9222.
 */
export interface ChromeExtensionBridge {
	readonly connected: boolean;
	getCdpWebSocketUrl(): Promise<string>;
}

export class ChromeExtensionBrowserProvider implements BrowserProvider {
	readonly kind = "extension" as const;
	private readonly bridge?: ChromeExtensionBridge;

	constructor(bridge?: ChromeExtensionBridge) {
		this.bridge = bridge;
	}

	async connect(_options: BrowserConnectOptions): Promise<BrowserConnection> {
		if (!this.bridge?.connected) {
			throw new Error(
				"Chrome extension browser provider is not implemented yet. " + "Use Chrome or headless mode instead.",
			);
		}
		const wsUrl = await this.bridge.getCdpWebSocketUrl();
		const browser = await chromium.connectOverCDP(wsUrl);
		const context = browser.contexts()[0] ?? (await browser.newContext());
		return {
			kind: this.kind,
			context,
			browser,
			description: "Chrome extension bridge",
			async close() {
				await browser.close();
			},
		};
	}
}

export function defaultProfileDir(agentDir: string): string {
	return join(agentDir, "browser-profile");
}

interface SharedPoolEntry {
	connectionPromise: Promise<BrowserConnection>;
	refCount: number;
	connected?: boolean;
}

const sharedPool = new Map<string, SharedPoolEntry>();

/**
 * Acquires a reference-counted BrowserConnection shared across concurrent Argon sessions
 * targeting the same profile directory or CDP endpoint, avoiding Chromium's profile lock error.
 */
export async function acquireSharedBrowser(
	provider: BrowserProvider,
	options: BrowserConnectOptions,
): Promise<BrowserConnection> {
	const key =
		provider.kind === "cdp"
			? `cdp:${resolveCdpEndpoint(options)}`
			: provider.kind === "extension"
				? "extension"
				: `profile:${options.profileDir}`;

	// Keep interactive prompts local to the requesting session, outside the shared promise.
	if (provider.kind === "cdp") await options.prepareChrome?.();
	let entry = sharedPool.get(key);
	if (!entry) {
		const connectionPromise = provider
			.connect(options)
			.then((conn) => {
				const remove = () => {
					if (sharedPool.get(key) === entry) sharedPool.delete(key);
				};
				conn.browser?.once?.("disconnected", remove);
				if (conn.browser?.isConnected?.() === false) {
					remove();
					throw new Error("Browser disconnected during connection");
				}
				if (entry) entry.connected = true;
				return conn;
			})
			.catch((err) => {
				if (sharedPool.get(key)?.connectionPromise === connectionPromise) {
					sharedPool.delete(key);
				}
				throw err;
			});
		entry = { connectionPromise, refCount: 0 };
		sharedPool.set(key, entry);
	}

	entry.refCount += 1;
	const conn = await entry.connectionPromise;
	let released = false;

	return {
		kind: conn.kind,
		context: conn.context,
		browser: conn.browser,
		cdpEndpoint: conn.cdpEndpoint,
		description: conn.description,
		async close() {
			if (released) return;
			released = true;
			const current = sharedPool.get(key);
			if (current !== entry) return;
			current.refCount -= 1;
			if (current.refCount <= 0) {
				sharedPool.delete(key);
				await conn.close();
			}
		},
	};
}

export function createBrowserProvider(kind?: BrowserProviderKind): BrowserProvider {
	const resolved: BrowserProviderKind =
		kind ??
		(process.env.ARGON_BROWSER_PROVIDER as BrowserProviderKind | undefined) ??
		(process.env.ARGON_BROWSER_CDP_URL ? "cdp" : "profile");

	switch (resolved) {
		case "cdp":
			return new CdpBrowserProvider();
		case "extension":
			return new ChromeExtensionBrowserProvider();
		default:
			return new ProfileBrowserProvider();
	}
}

export async function browserStatus(
	agentDir: string,
	settings?: BrowserSettings,
	launch = false,
): Promise<BrowserStatus> {
	const cfg = resolveBrowserSettings(settings, process.env);
	const { mode } = cfg;
	if (launch && mode !== "chrome") throw new Error("Only Chrome mode supports launching a browser.");
	const profileDir = defaultProfileDir(agentDir);
	if (mode === "extension")
		return { mode, connected: false, canLaunch: false, error: "Chrome extension mode is not implemented yet." };
	if (mode === "headless")
		return {
			mode,
			profileDir,
			connected: sharedPool.get(`profile:${profileDir}`)?.connected === true,
			canLaunch: false,
			...resolveChrome(cfg.executablePath),
		};
	return chromeStatus({ ...cfg, profileDir }, launch);
}
