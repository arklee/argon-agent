/**
 * Per-session browser controller.
 *
 * Lazily connects through a pluggable BrowserProvider, tracks the active page and recent
 * console/page errors, maintains the latest ARIA snapshot ref map, and cleans up on dispose.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
import {
	acquireSharedBrowser,
	type BrowserConnection,
	type BrowserConnectOptions,
	type BrowserProvider,
	createBrowserProvider,
} from "./provider.ts";
import { capturePageSnapshot, type ElementRef, resolveRefLocator } from "./snapshot.ts";

export interface ConsoleEntry {
	type: string;
	text: string;
	timestamp: number;
}

export interface NetworkEntry {
	method: string;
	url: string;
	status?: number;
	failed?: string;
	timestamp: number;
}

export interface TabInfo {
	index: number;
	url: string;
	title: string;
	active: boolean;
}

export interface BrowserControllerOptions {
	provider?: BrowserProvider;
	connectOptions: BrowserConnectOptions;
	/** Optional directory to spill truncated snapshots to disk so the agent can `read` them. */
	snapshotDir?: string;
}

const MAX_CONSOLE_ENTRIES = 50;
const MAX_NETWORK_ENTRIES = 50;
const DEFAULT_TIMEOUT_MS = 15_000;

export class BrowserController {
	private readonly provider: BrowserProvider;
	private readonly connectOptions: BrowserConnectOptions;
	private readonly snapshotDir?: string;
	private connection: BrowserConnection | null = null;
	private activePage: Page | null = null;
	private refs = new Map<string, ElementRef>();
	private consoleLogs: ConsoleEntry[] = [];
	private networkLogs: NetworkEntry[] = [];
	private trackedPages = new WeakSet<Page>();

	constructor(options: BrowserControllerOptions) {
		this.provider = options.provider ?? createBrowserProvider();
		this.connectOptions = options.connectOptions;
		this.snapshotDir = options.snapshotDir;
	}

	private trackPage(page: Page): void {
		if (this.trackedPages.has(page)) return;
		this.trackedPages.add(page);

		page.on("console", (msg) => {
			this.pushConsole(msg.type(), msg.text());
		});
		page.on("pageerror", (err) => {
			this.pushConsole("pageerror", err.message);
		});
		page.on("response", (res) => {
			this.pushNetwork({
				method: res.request().method(),
				url: res.url(),
				status: res.status(),
				timestamp: Date.now(),
			});
		});
		page.on("requestfailed", (req) => {
			this.pushNetwork({
				method: req.method(),
				url: req.url(),
				failed: req.failure()?.errorText ?? "failed",
				timestamp: Date.now(),
			});
		});
		page.on("close", () => {
			if (this.activePage === page) {
				const remaining = this.connection?.context.pages() ?? [];
				this.activePage = remaining[remaining.length - 1] ?? null;
				this.refs.clear();
			}
		});
	}

	private pushConsole(type: string, text: string): void {
		this.consoleLogs.push({ type, text, timestamp: Date.now() });
		if (this.consoleLogs.length > MAX_CONSOLE_ENTRIES) {
			this.consoleLogs.splice(0, this.consoleLogs.length - MAX_CONSOLE_ENTRIES);
		}
	}

	private pushNetwork(entry: NetworkEntry): void {
		this.networkLogs.push(entry);
		if (this.networkLogs.length > MAX_NETWORK_ENTRIES) {
			this.networkLogs.splice(0, this.networkLogs.length - MAX_NETWORK_ENTRIES);
		}
	}

	private spillSnapshotIfNeeded(fullText: string, truncated: boolean): string | undefined {
		if (!truncated || !this.snapshotDir) return undefined;
		try {
			mkdirSync(this.snapshotDir, { recursive: true });
			const filePath = join(this.snapshotDir, `browser-snapshot-${Date.now()}.txt`);
			writeFileSync(filePath, fullText, "utf8");
			return filePath;
		} catch {
			return undefined;
		}
	}

	private async ensurePage(): Promise<Page> {
		if (!this.connection) {
			this.connection = await acquireSharedBrowser(this.provider, this.connectOptions);
			for (const p of this.connection.context.pages()) this.trackPage(p);
			this.connection.context.on("page", (p) => {
				this.trackPage(p);
				this.activePage = p;
				this.refs.clear();
			});
		}
		if (!this.activePage || this.activePage.isClosed()) {
			const pages = this.connection.context.pages().filter((p) => !p.isClosed());
			this.activePage = pages[pages.length - 1] ?? (await this.connection.context.newPage());
			this.trackPage(this.activePage);
		}
		return this.activePage;
	}

	async navigate(url: string): Promise<{ url: string; title: string; snapshot: string; snapshotFile?: string }> {
		const page = await this.ensurePage();
		await page.goto(url, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT_MS });
		const snap = await capturePageSnapshot(page);
		this.refs = snap.refs;
		const snapshotFile = this.spillSnapshotIfNeeded(snap.fullText, snap.truncated);
		return {
			url: page.url(),
			title: await page.title(),
			snapshot: snapshotFile ? `${snap.text}\nFull snapshot saved to: ${snapshotFile}` : snap.text,
			snapshotFile,
		};
	}

	async snapshot(maxChars = 12_000): Promise<{ url: string; title: string; snapshot: string; snapshotFile?: string }> {
		const page = await this.ensurePage();
		const snap = await capturePageSnapshot(page, maxChars);
		this.refs = snap.refs;
		const snapshotFile = this.spillSnapshotIfNeeded(snap.fullText, snap.truncated);
		return {
			url: page.url(),
			title: await page.title(),
			snapshot: snapshotFile ? `${snap.text}\nFull snapshot saved to: ${snapshotFile}` : snap.text,
			snapshotFile,
		};
	}

	async click(ref: string): Promise<{ url: string; title: string }> {
		const page = await this.ensurePage();
		const locator = resolveRefLocator(page, this.refs, ref);
		await locator.click({ timeout: DEFAULT_TIMEOUT_MS });
		return { url: page.url(), title: await page.title() };
	}

	async hover(ref: string): Promise<void> {
		const page = await this.ensurePage();
		const locator = resolveRefLocator(page, this.refs, ref);
		await locator.hover({ timeout: DEFAULT_TIMEOUT_MS });
	}

	async selectOption(ref: string, values: string[]): Promise<string[]> {
		const page = await this.ensurePage();
		const locator = resolveRefLocator(page, this.refs, ref);
		return locator.selectOption(values, { timeout: DEFAULT_TIMEOUT_MS });
	}

	async upload(ref: string, files: string[]): Promise<void> {
		const page = await this.ensurePage();
		const locator = resolveRefLocator(page, this.refs, ref);
		await locator.setInputFiles(files, { timeout: DEFAULT_TIMEOUT_MS });
	}

	async fill(ref: string, value: string): Promise<{ url: string; title: string }> {
		const page = await this.ensurePage();
		const locator = resolveRefLocator(page, this.refs, ref);
		await locator.fill(value, { timeout: DEFAULT_TIMEOUT_MS });
		return { url: page.url(), title: await page.title() };
	}

	async press(key: string, ref?: string): Promise<void> {
		const page = await this.ensurePage();
		if (ref) {
			const locator = resolveRefLocator(page, this.refs, ref);
			await locator.press(key, { timeout: DEFAULT_TIMEOUT_MS });
		} else {
			await page.keyboard.press(key);
		}
	}

	async scroll(direction: "up" | "down", amount = 600): Promise<void> {
		const page = await this.ensurePage();
		const delta = direction === "down" ? amount : -amount;
		await page.mouse.wheel(0, delta);
	}

	async wait(ms: number): Promise<void> {
		const page = await this.ensurePage();
		await page.waitForTimeout(Math.min(Math.max(ms, 0), 30_000));
	}

	async screenshot(fullPage = false): Promise<{ base64: string; mimeType: "image/png"; url: string }> {
		const page = await this.ensurePage();
		const buffer = await page.screenshot({ type: "png", fullPage });
		return {
			base64: buffer.toString("base64"),
			mimeType: "image/png",
			url: page.url(),
		};
	}

	async evaluate(expression: string): Promise<string> {
		const page = await this.ensurePage();
		const result = await page.evaluate((code) => {
			// biome-ignore lint/security/noGlobalEval: explicit user-approved browser eval tool
			return globalThis.eval(code);
		}, expression);
		if (result === undefined) return "undefined";
		try {
			return typeof result === "string" ? result : JSON.stringify(result, null, 2);
		} catch {
			return String(result);
		}
	}

	async tabs(): Promise<TabInfo[]> {
		const page = await this.ensurePage();
		const pages = this.connection?.context.pages().filter((p) => !p.isClosed()) ?? [page];
		const infos: TabInfo[] = [];
		for (let i = 0; i < pages.length; i++) {
			const p = pages[i]!;
			infos.push({
				index: i,
				url: p.url(),
				title: await p.title().catch(() => ""),
				active: p === this.activePage,
			});
		}
		return infos;
	}

	async selectTab(index: number): Promise<TabInfo> {
		await this.ensurePage();
		const pages = this.connection?.context.pages().filter((p) => !p.isClosed()) ?? [];
		const target = pages[index];
		if (!target) {
			throw new Error(`Tab index ${index} out of range (${pages.length} open tabs).`);
		}
		this.activePage = target;
		this.refs.clear();
		await target.bringToFront();
		return {
			index,
			url: target.url(),
			title: await target.title().catch(() => ""),
			active: true,
		};
	}

	getConsoleLogs(limit = 30): ConsoleEntry[] {
		return this.consoleLogs.slice(-limit);
	}

	getNetworkLogs(limit = 30, failedOnly = false): NetworkEntry[] {
		const filtered = failedOnly
			? this.networkLogs.filter((e) => Boolean(e.failed) || (e.status !== undefined && e.status >= 400))
			: this.networkLogs;
		return filtered.slice(-limit);
	}

	async close(): Promise<void> {
		const conn = this.connection;
		this.connection = null;
		this.activePage = null;
		this.refs.clear();
		this.consoleLogs = [];
		this.networkLogs = [];
		if (conn) {
			await conn.close().catch(() => {});
		}
	}
}
