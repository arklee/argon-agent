/**
 * Per-session browser controller.
 *
 * Lazily connects through a pluggable BrowserProvider, tracks the active/foreground page,
 * pending dialogs, recent console/network entries (with layered detail), downloads and the
 * event queue appended to action results, and cleans up on dispose.
 */

import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type { Dialog, Download, Page, Route } from "playwright-core";
import {
	acquireSharedBrowser,
	type BrowserConnection,
	type BrowserConnectOptions,
	type BrowserProvider,
	createBrowserProvider,
} from "./provider.ts";
import { capturePageSnapshot, findInSnapshot, resolveRef, type SnapshotFindResult } from "./snapshot.ts";

export interface ConsoleEntry {
	type: string;
	text: string;
	timestamp: number;
}

export interface NetworkEntry {
	id: number;
	method: string;
	url: string;
	status?: number;
	failed?: string;
	timestamp: number;
	requestHeaders?: Record<string, string>;
	responseHeaders?: Record<string, string>;
	responseBody?: string;
	responseContentType?: string;
	responseTruncated?: boolean;
}

export interface TabInfo {
	index: number;
	url: string;
	title: string;
	active: boolean;
	focused?: boolean;
	pinned?: boolean;
}

export interface DialogInfo {
	type: string;
	message: string;
	defaultValue: string;
}

export interface WebMcpToolInfo {
	name: string;
	description?: string;
	inputSchema?: unknown;
}

export interface BrowserControllerOptions {
	provider?: BrowserProvider;
	connectOptions: BrowserConnectOptions;
	/** Optional directory to spill truncated snapshots/bodies to disk so the agent can `read` them. */
	snapshotDir?: string;
}

const MAX_CONSOLE_ENTRIES = 50;
const MAX_NETWORK_ENTRIES = 50;
const MAX_QUEUED_EVENTS = 50;
const MAX_CONSOLE_ERROR_EVENTS = 3;
const MAX_BODY_CAPTURE_BYTES = 200_000;
const DEFAULT_TIMEOUT_MS = 15_000;

type DownloadOutcome = { ok: true; path: string } | { ok: false; error: string };
const sharedDownloads = new WeakMap<Download, Promise<DownloadOutcome>>();

function saveDownloadOnce(download: Download, name: string, snapshotDir?: string): Promise<DownloadOutcome> {
	const existing = sharedDownloads.get(download);
	if (existing) return existing;
	const task = (async (): Promise<DownloadOutcome> => {
		let reserved: string | undefined;
		try {
			let path: string;
			if (snapshotDir) {
				const dir = resolve(snapshotDir, "downloads");
				mkdirSync(dir, { recursive: true });
				const ext = extname(name);
				const stem = name.slice(0, name.length - ext.length);
				for (let i = 0; ; i++) {
					path = join(dir, `${stem}${i ? ` (${i})` : ""}${ext}`);
					try {
						closeSync(openSync(path, "wx"));
						reserved = path;
						break;
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
					}
				}
				await download.saveAs(path);
			} else {
				const downloaded = await download.path();
				if (!downloaded) throw new Error("Download has no local path");
				path = resolve(downloaded);
			}
			return { ok: true, path };
		} catch (error) {
			if (reserved) {
				try {
					unlinkSync(reserved);
				} catch {}
			}
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	})();
	sharedDownloads.set(download, task);
	return task;
}

function isTextContentType(contentType: string | undefined): boolean {
	if (!contentType) return false;
	const lower = contentType.toLowerCase();
	return (
		lower.startsWith("text/") ||
		lower.includes("json") ||
		lower.includes("xml") ||
		lower.includes("javascript") ||
		lower.includes("ecmascript") ||
		lower.includes("x-www-form-urlencoded")
	);
}

export class BrowserController {
	private readonly provider: BrowserProvider;
	private readonly connectOptions: BrowserConnectOptions;
	private readonly snapshotDir?: string;
	private connection: BrowserConnection | null = null;
	private activePage: Page | null = null;
	private pinnedPage: Page | null = null;
	private pendingDialog: Dialog | null = null;
	private openingTab = false;
	private closed = false;
	private events: string[] = [];
	private consoleErrorCount = 0;
	private downloads = new Map<Promise<void>, string>();
	private consoleLogs: ConsoleEntry[] = [];
	private networkLogs: NetworkEntry[] = [];
	private nextNetworkId = 1;
	private trackedPages = new WeakSet<Page>();
	private cleanups: Array<() => void> = [];
	private activeRoutes = new Map<string, (route: Route) => Promise<void> | void>();

	constructor(options: BrowserControllerOptions) {
		this.provider = options.provider ?? createBrowserProvider();
		this.connectOptions = options.connectOptions;
		this.snapshotDir = options.snapshotDir;
	}

	private getAllPages(): Page[] {
		if (!this.connection) return [];
		const seen = new Set<Page>();
		const result: Page[] = [];
		const contexts = this.connection.browser ? this.connection.browser.contexts() : [this.connection.context];
		for (const ctx of contexts) {
			for (const p of ctx.pages()) {
				if (!p.isClosed() && !seen.has(p)) {
					seen.add(p);
					result.push(p);
				}
			}
		}
		return result;
	}

	private trackPage(page: Page): void {
		if (this.trackedPages.has(page)) return;
		this.trackedPages.add(page);

		const onConsole = (msg: { type: () => string; text: () => string }) => {
			this.pushConsole(msg.type(), msg.text());
			if (msg.type() === "error") this.queueConsoleError(msg.text());
		};
		const onPageError = (err: Error) => {
			this.pushConsole("pageerror", err.message);
			this.queueConsoleError(err.message);
		};
		const onDialog = (dialog: Dialog) => {
			this.pendingDialog = dialog;
			this.pushEvent(`Dialog opened (${dialog.type()}): ${dialog.message()}`);
		};
		const onDownload = (download: Download) => {
			const name = download.suggestedFilename().replace(/[\\/]/g, "_") || "download";
			const task = saveDownloadOnce(download, name, this.snapshotDir).then((res) => {
				if (this.closed) return;
				this.pushEvent(res.ok ? `Downloaded ${name} to ${res.path}` : `Download ${name} failed: ${res.error}`);
			});
			this.downloads.set(task, name);
			void task.finally(() => this.downloads.delete(task));
		};
		const onResponse = (res: Parameters<Page["on"]>[1] extends never ? never : import("playwright-core").Response) => {
			const headers = res.headers();
			const contentType = headers["content-type"];
			const entry: NetworkEntry = {
				id: this.nextNetworkId++,
				method: res.request().method(),
				url: res.url(),
				status: res.status(),
				timestamp: Date.now(),
				requestHeaders: res.request().headers(),
				responseHeaders: headers,
				responseContentType: contentType,
			};
			this.pushNetwork(entry);
			if (isTextContentType(contentType)) {
				void res
					.text()
					.then((text) => {
						if (text.length > MAX_BODY_CAPTURE_BYTES) {
							entry.responseBody = text.slice(0, MAX_BODY_CAPTURE_BYTES);
							entry.responseTruncated = true;
						} else {
							entry.responseBody = text;
						}
					})
					.catch(() => {});
			}
		};
		const onRequestFailed = (req: import("playwright-core").Request) => {
			this.pushNetwork({
				id: this.nextNetworkId++,
				method: req.method(),
				url: req.url(),
				failed: req.failure()?.errorText ?? "failed",
				timestamp: Date.now(),
				requestHeaders: req.headers(),
			});
		};
		const onClose = () => {
			if (this.pinnedPage === page) {
				this.pinnedPage = null;
			}
			if (this.activePage === page) {
				const remaining = this.getAllPages();
				this.activePage = remaining[remaining.length - 1] ?? null;
			}
		};

		page.on("console", onConsole);
		page.on("pageerror", onPageError);
		page.on("dialog", onDialog);
		page.on("download", onDownload);
		page.on("response", onResponse);
		page.on("requestfailed", onRequestFailed);
		page.on("close", onClose);

		const off = (event: string, fn: (...args: never[]) => void) => {
			if (typeof page.off === "function") {
				(page.off as unknown as (e: string, cb: (...args: never[]) => void) => void)(event, fn);
			}
		};
		this.cleanups.push(
			() => off("console", onConsole as (...args: never[]) => void),
			() => off("pageerror", onPageError as (...args: never[]) => void),
			() => off("dialog", onDialog as (...args: never[]) => void),
			() => off("download", onDownload as (...args: never[]) => void),
			() => off("response", onResponse as (...args: never[]) => void),
			() => off("requestfailed", onRequestFailed as (...args: never[]) => void),
			() => off("close", onClose),
		);
	}

	private pushEvent(line: string): void {
		this.events.push(line);
		if (this.events.length > MAX_QUEUED_EVENTS) {
			this.events.splice(0, this.events.length - MAX_QUEUED_EVENTS);
		}
	}

	private queueConsoleError(text: string): void {
		this.consoleErrorCount += 1;
		if (this.consoleErrorCount <= MAX_CONSOLE_ERROR_EVENTS) {
			this.pushEvent(`Console error: ${text.slice(0, 200)}`);
		}
	}

	async drainEvents(): Promise<string[]> {
		if (this.downloads.size) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				Promise.all([...this.downloads.keys()]),
				new Promise<void>((resolveTimer) => {
					timer = setTimeout(resolveTimer, 2000);
				}),
			]);
			if (timer) clearTimeout(timer);
		}
		const lines = this.events.splice(0);
		const droppedErrors = Math.max(0, this.consoleErrorCount - MAX_CONSOLE_ERROR_EVENTS);
		this.consoleErrorCount = 0;
		if (droppedErrors > 0) lines.push(`… and ${droppedErrors} more console errors (use console)`);
		for (const name of this.downloads.values()) lines.push(`Downloading ${name} ...`);
		return lines;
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

	private spillTextIfNeeded(prefix: string, fullText: string, truncated: boolean): string | undefined {
		if (!truncated || !this.snapshotDir) return undefined;
		try {
			mkdirSync(this.snapshotDir, { recursive: true });
			const filePath = join(this.snapshotDir, `${prefix}-${Date.now()}.txt`);
			writeFileSync(filePath, fullText, "utf8");
			return filePath;
		} catch {
			return undefined;
		}
	}

	private async resolveForegroundPage(pages: Page[]): Promise<Page | null> {
		if (pages.length === 0) return null;

		const cdpEndpoint = this.connection?.cdpEndpoint;
		if (cdpEndpoint) {
			try {
				const base = cdpEndpoint.replace(/\/$/, "");
				if (base.startsWith("http://") || base.startsWith("https://")) {
					const res = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(1500) });
					if (res.ok) {
						const targets = (await res.json()) as Array<{ type?: string; url?: string; title?: string }>;
						const top = targets.find((t) => t.type === "page" && t.url);
						if (top?.url) {
							const byUrl = pages.filter((p) => p.url() === top.url);
							if (byUrl.length === 1) return byUrl[0]!;
							if (byUrl.length > 1 && top.title) {
								for (const candidate of byUrl) {
									const title = await candidate.title().catch(() => "");
									if (title === top.title) return candidate;
								}
								return byUrl[0]!;
							}
						}
					}
				}
			} catch {
				// Fall through to visibility/focus probe.
			}
		}

		const states = await Promise.all(
			pages.map(async (p) => {
				try {
					return await p.evaluate(() => {
						const doc = (globalThis as unknown as { document?: { visibilityState?: string; hasFocus?: () => boolean } })
							.document;
						return {
							visible: doc?.visibilityState === "visible",
							focused: doc?.hasFocus?.() ?? false,
						};
					});
				} catch {
					return { visible: false, focused: false };
				}
			}),
		);
		const focusedIdx = states.findIndex((s) => s.focused && s.visible);
		if (focusedIdx >= 0) return pages[focusedIdx]!;
		const visibleIdx = states.findIndex((s) => s.visible);
		if (visibleIdx >= 0) return pages[visibleIdx]!;
		return null;
	}

	private async ensurePage(): Promise<Page> {
		if (!this.connection) {
			this.closed = false;
			const connection = await acquireSharedBrowser(this.provider, this.connectOptions);
			this.connection = connection;
			const disconnected = () => {
				if (this.connection === connection) void this.close();
			};
			connection.browser?.once?.("disconnected", disconnected);
			this.cleanups.push(() => connection.browser?.off?.("disconnected", disconnected));
			if (connection.browser?.isConnected?.() === false) {
				await this.close();
				throw new Error("Browser disconnected during connection");
			}
			for (const p of this.getAllPages()) this.trackPage(p);
			const contexts = this.connection.browser ? this.connection.browser.contexts() : [this.connection.context];
			for (const ctx of contexts) {
				const onPage = (p: Page) => {
					this.trackPage(p);
					if (!this.openingTab) {
						this.pushEvent(`New tab opened: ${p.url() || "about:blank"}${!this.pinnedPage ? " (now active)" : ""}`);
					}
					if (!this.pinnedPage) {
						this.activePage = p;
					}
				};
				ctx.on("page", onPage);
				this.cleanups.push(() => {
					if (typeof ctx.off === "function") {
						ctx.off("page", onPage);
					}
				});
			}
		}

		if (this.pinnedPage && !this.pinnedPage.isClosed()) {
			this.activePage = this.pinnedPage;
			return this.pinnedPage;
		}
		this.pinnedPage = null;

		const pages = this.getAllPages();
		for (const p of pages) this.trackPage(p);

		const fg = await this.resolveForegroundPage(pages);
		if (fg) {
			if (this.activePage !== fg) {
				this.activePage = fg;
			}
			return fg;
		}

		if (!this.activePage || this.activePage.isClosed()) {
			this.activePage = pages[pages.length - 1] ?? (await this.connection.context.newPage());
			this.trackPage(this.activePage);
		}
		return this.activePage;
	}

	getPendingDialogInfo(): DialogInfo | null {
		if (!this.pendingDialog) return null;
		return {
			type: this.pendingDialog.type(),
			message: this.pendingDialog.message(),
			defaultValue: this.pendingDialog.defaultValue(),
		};
	}

	async acceptDialog(promptText?: string): Promise<string> {
		const dialog = this.pendingDialog;
		if (!dialog) {
			throw new Error("No pending browser dialog to accept.");
		}
		this.pendingDialog = null;
		const msg = dialog.message();
		await dialog.accept(promptText);
		return `Accepted ${dialog.type()} dialog: "${msg}"`;
	}

	async dismissDialog(): Promise<string> {
		const dialog = this.pendingDialog;
		if (!dialog) {
			throw new Error("No pending browser dialog to dismiss.");
		}
		this.pendingDialog = null;
		const msg = dialog.message();
		await dialog.dismiss();
		return `Dismissed ${dialog.type()} dialog: "${msg}"`;
	}

	private formatDialogWarning(): string {
		const info = this.getPendingDialogInfo();
		if (!info) return "";
		return `\n[Pending ${info.type} dialog: "${info.message}" — call dialog_accept or dialog_dismiss to handle it]`;
	}

	async navigate(url: string): Promise<{ url: string; title: string; snapshot: string; snapshotFile?: string }> {
		const page = await this.ensurePage();
		await page.goto(url, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT_MS });
		const snap = await capturePageSnapshot(page);
		const snapshotFile = this.spillTextIfNeeded("browser-snapshot", snap.fullText, snap.truncated);
		return {
			url: page.url(),
			title: await page.title(),
			snapshot:
				(snapshotFile ? `${snap.text}\nFull snapshot saved to: ${snapshotFile}` : snap.text) +
				this.formatDialogWarning(),
			snapshotFile,
		};
	}

	async goBack(): Promise<{ url: string; title: string }> {
		const page = await this.ensurePage();
		await page.goBack({ waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT_MS });
		return { url: page.url(), title: await page.title() };
	}

	async goForward(): Promise<{ url: string; title: string }> {
		const page = await this.ensurePage();
		await page.goForward({ waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT_MS });
		return { url: page.url(), title: await page.title() };
	}

	async reload(): Promise<{ url: string; title: string }> {
		const page = await this.ensurePage();
		await page.reload({ waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT_MS });
		return { url: page.url(), title: await page.title() };
	}

	async snapshot(
		ref?: string,
		maxChars = 12_000,
		depth?: number,
	): Promise<{ url: string; title: string; snapshot: string; snapshotFile?: string }> {
		const page = await this.ensurePage();
		const target = ref ? await resolveRef(page, ref) : undefined;
		const snap = await capturePageSnapshot(page, maxChars, target, depth);
		const snapshotFile = this.spillTextIfNeeded("browser-snapshot", snap.fullText, snap.truncated);
		return {
			url: page.url(),
			title: await page.title(),
			snapshot:
				(snapshotFile ? `${snap.text}\nFull snapshot saved to: ${snapshotFile}` : snap.text) +
				this.formatDialogWarning(),
			snapshotFile,
		};
	}

	async find(query: string, contextLines = 2): Promise<SnapshotFindResult & { url: string; title: string }> {
		const page = await this.ensurePage();
		const snap = await capturePageSnapshot(page, 12_000);
		const found = findInSnapshot(snap.fullText, query, contextLines);
		return {
			...found,
			url: page.url(),
			title: await page.title(),
		};
	}

	async click(ref: string): Promise<{ url: string; title: string }> {
		const page = await this.ensurePage();
		const locator = await resolveRef(page, ref);
		await locator.click({ timeout: DEFAULT_TIMEOUT_MS });
		return { url: page.url(), title: await page.title() };
	}

	async dblclick(ref: string): Promise<{ url: string; title: string }> {
		const page = await this.ensurePage();
		const locator = await resolveRef(page, ref);
		await locator.dblclick({ timeout: DEFAULT_TIMEOUT_MS });
		return { url: page.url(), title: await page.title() };
	}

	async hover(ref: string): Promise<void> {
		const page = await this.ensurePage();
		const locator = await resolveRef(page, ref);
		await locator.hover({ timeout: DEFAULT_TIMEOUT_MS });
	}

	async check(ref: string): Promise<void> {
		const page = await this.ensurePage();
		const locator = await resolveRef(page, ref);
		await locator.check({ timeout: DEFAULT_TIMEOUT_MS });
	}

	async uncheck(ref: string): Promise<void> {
		const page = await this.ensurePage();
		const locator = await resolveRef(page, ref);
		await locator.uncheck({ timeout: DEFAULT_TIMEOUT_MS });
	}

	async selectOption(ref: string, values: string[]): Promise<string[]> {
		const page = await this.ensurePage();
		const locator = await resolveRef(page, ref);
		return locator.selectOption(values, { timeout: DEFAULT_TIMEOUT_MS });
	}

	async upload(ref: string, files: string[]): Promise<void> {
		const page = await this.ensurePage();
		const locator = await resolveRef(page, ref);
		await locator.setInputFiles(files, { timeout: DEFAULT_TIMEOUT_MS });
	}

	async fill(ref: string, value: string): Promise<{ url: string; title: string }> {
		const page = await this.ensurePage();
		const locator = await resolveRef(page, ref);
		await locator.fill(value, { timeout: DEFAULT_TIMEOUT_MS });
		return { url: page.url(), title: await page.title() };
	}

	async type(ref: string, value: string): Promise<{ url: string; title: string }> {
		const page = await this.ensurePage();
		const locator = await resolveRef(page, ref);
		await locator.pressSequentially(value, { timeout: DEFAULT_TIMEOUT_MS });
		return { url: page.url(), title: await page.title() };
	}

	async drag(ref: string, targetRef: string): Promise<void> {
		const page = await this.ensurePage();
		const source = await resolveRef(page, ref);
		const target = await resolveRef(page, targetRef);
		await source.dragTo(target, { timeout: DEFAULT_TIMEOUT_MS });
	}

	async press(key: string, ref?: string): Promise<void> {
		const page = await this.ensurePage();
		if (ref) {
			const locator = await resolveRef(page, ref);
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

	async resize(width: number, height: number): Promise<void> {
		const page = await this.ensurePage();
		await page.setViewportSize({ width, height });
	}

	async highlight(ref?: string): Promise<void> {
		const page = await this.ensurePage();
		if (!ref) {
			await page.evaluate(() => {
				const doc = (
					globalThis as unknown as {
						document?: { querySelectorAll: (s: string) => Iterable<{ remove: () => void }> };
					}
				).document;
				if (!doc) return;
				for (const el of doc.querySelectorAll("[data-argon-highlight]")) {
					el.remove();
				}
			});
			return;
		}
		const locator = await resolveRef(page, ref);
		await locator.evaluate((el, label) => {
			const doc = (
				globalThis as unknown as {
					document: {
						createElement: (tag: string) => {
							setAttribute: (k: string, v: string) => void;
							style: Record<string, string>;
						};
						body: { appendChild: (child: unknown) => void };
					};
				}
			).document;
			const rect = el.getBoundingClientRect();
			const box = doc.createElement("div");
			box.setAttribute("data-argon-highlight", label);
			Object.assign(box.style, {
				position: "fixed",
				left: `${rect.left}px`,
				top: `${rect.top}px`,
				width: `${rect.width}px`,
				height: `${rect.height}px`,
				border: "2px solid #ef4444",
				background: "rgba(239, 68, 68, 0.12)",
				zIndex: "2147483647",
				pointerEvents: "none",
				boxSizing: "border-box",
			});
			doc.body.appendChild(box);
		}, ref);
	}

	async wait(ms: number): Promise<void> {
		const page = await this.ensurePage();
		await page.waitForTimeout(Math.min(Math.max(ms, 0), 30_000));
	}

	async screenshot(fullPage = false, ref?: string): Promise<{ base64: string; mimeType: "image/png"; url: string }> {
		const page = await this.ensurePage();
		const buffer = ref
			? await (await resolveRef(page, ref)).screenshot({ type: "png", timeout: DEFAULT_TIMEOUT_MS })
			: await page.screenshot({ type: "png", fullPage });
		return {
			base64: buffer.toString("base64"),
			mimeType: "image/png",
			url: page.url(),
		};
	}

	async evaluate(expression: string, ref?: string): Promise<string> {
		const page = await this.ensurePage();
		const result = ref
			? await (await resolveRef(page, ref)).evaluate((el, code) => {
					// biome-ignore lint/security/noGlobalEval: explicit user-approved browser eval tool
					const value = globalThis.eval(`(${code}\n)`);
					return typeof value === "function" ? value(el) : value;
				}, expression)
			: await page.evaluate((code) => {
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
		const active = await this.ensurePage();
		const pages = this.getAllPages();
		const fg = await this.resolveForegroundPage(pages);
		const infos: TabInfo[] = [];
		for (let i = 0; i < pages.length; i++) {
			const p = pages[i]!;
			infos.push({
				index: i,
				url: p.url(),
				title: await p.title().catch(() => ""),
				active: p === active,
				focused: fg ? p === fg : undefined,
				pinned: this.pinnedPage ? p === this.pinnedPage : undefined,
			});
		}
		return infos;
	}

	async selectTab(index: number): Promise<TabInfo> {
		await this.ensurePage();
		const pages = this.getAllPages();
		if (index === -1) {
			this.pinnedPage = null;
			const fg = (await this.resolveForegroundPage(pages)) ?? pages[pages.length - 1];
			if (!fg) throw new Error("No open tabs.");
			this.activePage = fg;
			const fgIdx = pages.indexOf(fg);
			return {
				index: Math.max(fgIdx, 0),
				url: fg.url(),
				title: await fg.title().catch(() => ""),
				active: true,
				focused: true,
				pinned: false,
			};
		}
		const target = pages[index];
		if (!target) {
			throw new Error(`Tab index ${index} out of range (${pages.length} open tabs).`);
		}
		this.pinnedPage = target;
		this.activePage = target;
		await target.bringToFront();
		return {
			index,
			url: target.url(),
			title: await target.title().catch(() => ""),
			active: true,
			focused: true,
			pinned: true,
		};
	}

	async newTab(url?: string): Promise<TabInfo> {
		await this.ensurePage();
		const ctx = this.connection!.context;
		this.openingTab = true;
		let page: Page;
		try {
			page = await ctx.newPage();
		} finally {
			this.openingTab = false;
		}
		this.trackPage(page);
		this.pinnedPage = page;
		this.activePage = page;
		if (url) {
			await page.goto(url, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT_MS });
		}
		const pages = this.getAllPages();
		const index = pages.indexOf(page);
		return {
			index: index >= 0 ? index : pages.length - 1,
			url: page.url(),
			title: await page.title().catch(() => ""),
			active: true,
			focused: true,
			pinned: true,
		};
	}

	async closeTab(index?: number): Promise<void> {
		const active = await this.ensurePage();
		const pages = this.getAllPages();
		const target = index !== undefined ? pages[index] : active;
		if (!target) {
			throw new Error(`Tab index ${index} out of range (${pages.length} open tabs).`);
		}
		await target.close();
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

	getNetworkDetail(id: number): { summary: NetworkEntry; text: string } {
		const entry = this.networkLogs.find((e) => e.id === id);
		if (!entry) {
			throw new Error(`Network entry #${id} not found (only recent ${MAX_NETWORK_ENTRIES} entries are kept).`);
		}
		const lines = [
			`#${entry.id} ${entry.method} ${entry.status ?? entry.failed ?? "?"} ${entry.url}`,
			`Request Headers: ${JSON.stringify(entry.requestHeaders ?? {}, null, 2)}`,
			`Response Headers: ${JSON.stringify(entry.responseHeaders ?? {}, null, 2)}`,
		];
		if (entry.responseBody !== undefined) {
			const maxInline = 12_000;
			if (entry.responseBody.length > maxInline) {
				const filePath = this.spillTextIfNeeded(`network-body-${entry.id}`, entry.responseBody, true);
				lines.push(
					`Response Body (truncated to ${maxInline} chars${entry.responseTruncated ? ", capture capped" : ""}):\n${entry.responseBody.slice(0, maxInline)}${filePath ? `\nFull body saved to: ${filePath}` : ""}`,
				);
			} else {
				lines.push(`Response Body:\n${entry.responseBody}`);
			}
		} else {
			lines.push("Response Body: (not captured or binary)");
		}
		return { summary: entry, text: lines.join("\n\n") };
	}

	async route(pattern: string, options: { status?: number; body?: string; contentType?: string }): Promise<void> {
		await this.ensurePage();
		const ctx = this.connection!.context;
		const existing = this.activeRoutes.get(pattern);
		if (existing) {
			await ctx.unroute(pattern, existing);
		}
		const handler = async (route: Route) => {
			await route.fulfill({
				status: options.status ?? 200,
				contentType: options.contentType ?? "application/json",
				body: options.body ?? "",
			});
		};
		this.activeRoutes.set(pattern, handler);
		await ctx.route(pattern, handler);
	}

	async unroute(pattern?: string): Promise<void> {
		await this.ensurePage();
		const ctx = this.connection!.context;
		if (pattern) {
			const handler = this.activeRoutes.get(pattern);
			this.activeRoutes.delete(pattern);
			await ctx.unroute(pattern, handler);
		} else {
			for (const [pat, handler] of this.activeRoutes) {
				await ctx.unroute(pat, handler);
			}
			this.activeRoutes.clear();
		}
	}

	async setOffline(offline: boolean): Promise<void> {
		await this.ensurePage();
		await this.connection!.context.setOffline(offline);
	}

	async setColorScheme(scheme: "light" | "dark" | "no-preference"): Promise<void> {
		const page = await this.ensurePage();
		await page.emulateMedia({ colorScheme: scheme });
	}

	async saveState(filePath: string): Promise<void> {
		await this.ensurePage();
		await this.connection!.context.storageState({ path: filePath });
	}

	async loadState(filePath: string): Promise<{ cookiesAdded: number; originsApplied: number }> {
		const page = await this.ensurePage();
		const raw = readFileSync(filePath, "utf8");
		const parsed = JSON.parse(raw) as {
			cookies?: Parameters<BrowserConnection["context"]["addCookies"]>[0];
			origins?: Array<{ origin: string; localStorage?: Array<{ name: string; value: string }> }>;
		};
		let cookiesAdded = 0;
		if (Array.isArray(parsed.cookies) && parsed.cookies.length > 0) {
			await this.connection!.context.addCookies(parsed.cookies);
			cookiesAdded = parsed.cookies.length;
		}
		let originsApplied = 0;
		if (Array.isArray(parsed.origins) && parsed.origins.length > 0) {
			const currentOrigin = await page
				.evaluate(() => (globalThis as unknown as { location?: { origin?: string } }).location?.origin ?? "")
				.catch(() => "");
			for (const entry of parsed.origins) {
				if (entry.origin === currentOrigin && Array.isArray(entry.localStorage)) {
					await page.evaluate((items) => {
						const storage = (globalThis as unknown as { localStorage?: { setItem: (k: string, v: string) => void } })
							.localStorage;
						if (!storage) return;
						for (const item of items) {
							storage.setItem(item.name, item.value);
						}
					}, entry.localStorage);
					originsApplied += 1;
				}
			}
		}
		return { cookiesAdded, originsApplied };
	}

	async listWebMcpTools(): Promise<WebMcpToolInfo[]> {
		const page = await this.ensurePage();
		return page.evaluate(async () => {
			const nav = (globalThis as unknown as { navigator?: { modelContext?: Record<string, unknown> } }).navigator;
			const mc = nav?.modelContext;
			if (!mc) return [];
			const fn = (mc.listTools ?? mc.getTools) as (() => Promise<unknown> | unknown) | undefined;
			if (typeof fn !== "function") return [];
			const res = await fn.call(mc);
			if (!Array.isArray(res)) return [];
			return res.map((t: Record<string, unknown>) => ({
				name: String(t.name ?? ""),
				description: typeof t.description === "string" ? t.description : undefined,
				inputSchema: t.inputSchema,
			}));
		});
	}

	async callWebMcpTool(name: string, args?: Record<string, unknown>): Promise<string> {
		const page = await this.ensurePage();
		const result = await page.evaluate(
			async ({ toolName, toolArgs }) => {
				const nav = (globalThis as unknown as { navigator?: { modelContext?: Record<string, unknown> } }).navigator;
				const mc = nav?.modelContext;
				if (!mc) {
					throw new Error("WebMCP (navigator.modelContext) is not available on this page.");
				}
				const fn = (mc.callTool ?? mc.executeTool) as
					| ((n: string, a?: Record<string, unknown>) => Promise<unknown> | unknown)
					| undefined;
				if (typeof fn !== "function") {
					throw new Error("navigator.modelContext does not expose callTool/executeTool.");
				}
				return await fn.call(mc, toolName, toolArgs ?? {});
			},
			{ toolName: name, toolArgs: args },
		);
		if (result === undefined) return "undefined";
		try {
			return typeof result === "string" ? result : JSON.stringify(result, null, 2);
		} catch {
			return String(result);
		}
	}

	async close(): Promise<void> {
		this.closed = true;
		for (const cleanup of this.cleanups.splice(0)) {
			try {
				cleanup();
			} catch {}
		}
		this.trackedPages = new WeakSet<Page>();
		const conn = this.connection;
		this.connection = null;
		this.activePage = null;
		this.pinnedPage = null;
		this.pendingDialog = null;
		this.events = [];
		this.consoleErrorCount = 0;
		this.downloads.clear();
		this.consoleLogs = [];
		this.networkLogs = [];
		this.activeRoutes.clear();
		if (conn) {
			await conn.close().catch(() => {});
		}
	}
}
