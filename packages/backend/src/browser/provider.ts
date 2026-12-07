/**
 * Browser connection providers.
 *
 * Decouples "how we attach to a browser" from "how the LLM interacts with a page".
 * Currently implements:
 *   - `profile`: launches system Chrome with a dedicated persistent profile under $ARGON_HOME.
 *   - `cdp`: attaches to an existing Chromium instance over CDP (e.g. http://127.0.0.1:9222).
 *   - `extension`: reserved placeholder for a future Chrome Extension bridge (Native Messaging / WS).
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Browser, type BrowserContext, chromium } from "playwright-core";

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
	/** Run headless when launching a browser (default: false so the user can see and take over). */
	headless?: boolean;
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
		const headless = options.headless ?? false;
		const executablePath = options.executablePath ?? process.env.ARGON_BROWSER_EXECUTABLE;

		const launchBase = {
			headless,
			viewport: null,
			args: ["--no-first-run", "--no-default-browser-check"],
		};

		let context: BrowserContext;
		if (executablePath) {
			context = await chromium.launchPersistentContext(options.profileDir, {
				...launchBase,
				executablePath,
			});
		} else {
			try {
				context = await chromium.launchPersistentContext(options.profileDir, {
					...launchBase,
					channel: "chrome",
				});
			} catch {
				// Fall back to Edge if Chrome is not installed on the machine.
				context = await chromium.launchPersistentContext(options.profileDir, {
					...launchBase,
					channel: "msedge",
				});
			}
		}

		return {
			kind: this.kind,
			context,
			description: `Persistent browser profile (${options.profileDir})`,
			async close() {
				await context.close();
			},
		};
	}
}

function resolveCdpEndpoint(options: BrowserConnectOptions): string {
	return options.cdpEndpoint?.trim() || process.env.ARGON_BROWSER_CDP_URL?.trim() || "http://127.0.0.1:9222";
}

/**
 * Attaches to an already-running Chromium browser via CDP.
 * Closing the connection detaches without terminating the user's browser.
 */
export class CdpBrowserProvider implements BrowserProvider {
	readonly kind = "cdp" as const;

	async connect(options: BrowserConnectOptions): Promise<BrowserConnection> {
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
				"Chrome extension browser provider is not implemented yet. " +
					"Use the default persistent profile provider or set ARGON_BROWSER_CDP_URL to attach via CDP.",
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
				: `profile:${options.profileDir}:${options.headless ? "1" : "0"}`;

	let entry = sharedPool.get(key);
	if (!entry) {
		const connectionPromise = provider.connect(options).catch((err) => {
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
			if (!current) return;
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
