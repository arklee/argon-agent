import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
	acquireSharedBrowser,
	BrowserController,
	type BrowserProvider,
	CdpBrowserProvider,
	ChromeExtensionBrowserProvider,
	ExtensionBridgeServer,
	findInSnapshot,
	isReadOnlyBrowserCall,
	truncateSnapshot,
} from "../src/browser/index.ts";
import { capturePageSnapshot, resolveRef } from "../src/browser/snapshot.ts";
import { describeToolCall } from "../src/tool-display.ts";

describe("snapshot formatting and refs", () => {
	it("truncates on line boundaries while preserving the full snapshot", () => {
		const raw = Array.from({ length: 50 }, (_, i) => `  - button "Action ${i}" [ref=e${i}]`).join("\n");
		const result = truncateSnapshot(raw, 120);
		expect(result.truncated).toBe(true);
		expect(result.fullText).toBe(raw);
		expect(result.text).toContain("snapshot truncated at 120 chars");
	});
	it("passes depth to Playwright AI snapshots", async () => {
		const ariaSnapshot = vi.fn(async () => "- generic [ref=e1]");
		await capturePageSnapshot({ ariaSnapshot } as never, 120, undefined, 2);
		expect(ariaSnapshot).toHaveBeenCalledWith({ mode: "ai", depth: 2 });
	});
	it("normalizes and validates refs", async () => {
		const locator = { count: async () => 1 };
		const page = { locator: vi.fn((_selector: string) => locator) };
		for (const ref of ["e3", "@e3", "f1e2", "@f1e2"]) await resolveRef(page as never, ref);
		expect(page.locator.mock.calls.map(([selector]) => selector)).toEqual([
			"aria-ref=e3",
			"aria-ref=e3",
			"aria-ref=f1e2",
			"aria-ref=f1e2",
		]);
		await expect(resolveRef(page as never, "e3 bad")).rejects.toThrow("Invalid element ref");
	});
});

describe("isReadOnlyBrowserCall", () => {
	it("allows read-only actions and requires approval for mutating actions", () => {
		expect(isReadOnlyBrowserCall("browser", { action: "snapshot" })).toBe(true);
		expect(isReadOnlyBrowserCall("browser", { action: "screenshot" })).toBe(true);
		expect(isReadOnlyBrowserCall("browser", { action: "tabs" })).toBe(true);
		expect(isReadOnlyBrowserCall("browser", { action: "console" })).toBe(true);

		expect(isReadOnlyBrowserCall("browser", { action: "navigate", url: "https://example.com" })).toBe(false);
		expect(isReadOnlyBrowserCall("browser", { action: "click", ref: "@e1" })).toBe(false);
		expect(isReadOnlyBrowserCall("browser", { action: "fill", ref: "@e1", value: "hi" })).toBe(false);
		expect(isReadOnlyBrowserCall("browser", { action: "evaluate", expression: "1+1" })).toBe(false);
		expect(isReadOnlyBrowserCall("bash", { action: "snapshot" })).toBe(false);
	});
});

describe("ChromeExtensionBrowserProvider", () => {
	it("throws a clear placeholder error when no extension bridge is connected", async () => {
		const provider = new ChromeExtensionBrowserProvider();
		await expect(provider.connect({ profileDir: "/tmp/unused" })).rejects.toThrow(
			/Chrome extension browser provider is not implemented yet/,
		);
	});
});

describe("CdpBrowserProvider", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
	});

	it.each([
		[undefined, undefined, "http://127.0.0.1:9222"],
		["", "", "http://127.0.0.1:9222"],
		["   ", "   ", "http://127.0.0.1:9222"],
		[undefined, "http://localhost:9333", "http://localhost:9333"],
		["", "http://localhost:9333", "http://localhost:9333"],
		["http://localhost:9444", "http://localhost:9333", "http://localhost:9444"],
	])("resolves endpoint %j with environment %j to %s", async (cdpEndpoint, env, expected) => {
		vi.stubEnv("ARGON_BROWSER_CDP_URL", env);
		vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ Browser: "Chrome/123" }));
		const connect = vi.spyOn(chromium, "connectOverCDP").mockResolvedValue({
			contexts: () => [{}],
			close: async () => {},
		} as never);
		const connection = await new CdpBrowserProvider().connect({ profileDir: "/tmp/unused", cdpEndpoint });
		expect(connect).toHaveBeenCalledWith(expected);
		await connection.close();
	});
});

describe("acquireSharedBrowser", () => {
	it("shares one connection across concurrent callers and closes only when the last caller releases", async () => {
		let connects = 0;
		let closes = 0;
		const fakeProvider: BrowserProvider = {
			kind: "profile",
			async connect() {
				connects += 1;
				return {
					kind: "profile",
					context: {} as never,
					description: "fake",
					async close() {
						closes += 1;
					},
				};
			},
		};
		const opts = { profileDir: `/tmp/argon-shared-test-${Date.now()}`, headless: true };
		const [c1, c2] = await Promise.all([
			acquireSharedBrowser(fakeProvider, opts),
			acquireSharedBrowser(fakeProvider, opts),
		]);
		expect(connects).toBe(1);
		await c1.close();
		expect(closes).toBe(0);
		await c2.close();
		expect(closes).toBe(1);
	});
});

describe("ExtensionBridgeServer", () => {
	it("enforces token auth and relays messages between /cdp and /extension", async () => {
		const bridge = new ExtensionBridgeServer("secret-token");
		const port = await bridge.start(0);
		try {
			// Invalid token should be rejected with 401.
			await expect(
				new Promise<void>((resolve, reject) => {
					const bad = new WebSocket(`ws://127.0.0.1:${port}/extension?token=wrong`);
					bad.on("open", () => {
						bad.close();
						resolve();
					});
					bad.on("error", reject);
				}),
			).rejects.toThrow();

			const extWs = new WebSocket(`ws://127.0.0.1:${port}/extension?token=secret-token`);
			await new Promise<void>((resolve, reject) => {
				extWs.once("open", () => resolve());
				extWs.once("error", reject);
			});
			expect(bridge.connected).toBe(true);

			const cdpUrl = await bridge.getCdpWebSocketUrl();
			const cdpWs = new WebSocket(cdpUrl);
			await new Promise<void>((resolve, reject) => {
				cdpWs.once("open", () => resolve());
				cdpWs.once("error", reject);
			});

			const receivedByExt = new Promise<string>((resolve) => {
				extWs.once("message", (data) => resolve(data.toString()));
			});
			cdpWs.send(JSON.stringify({ id: 1, method: "Page.navigate" }));
			expect(await receivedByExt).toContain("Page.navigate");

			const receivedByCdp = new Promise<string>((resolve) => {
				cdpWs.once("message", (data) => resolve(data.toString()));
			});
			extWs.send(JSON.stringify({ id: 1, result: { frameId: "f1" } }));
			expect(await receivedByCdp).toContain("f1");

			cdpWs.close();
			extWs.close();
		} finally {
			await bridge.close();
		}
	});
});

describe("describeToolCall for browser", () => {
	it("formats concise summaries without leaking fill values", () => {
		expect(describeToolCall("browser", { action: "navigate", url: "https://example.com" }).summary).toBe(
			"navigate https://example.com",
		);
		expect(describeToolCall("browser", { action: "fill", ref: "@e2", value: "super-secret" }).summary).toBe("fill @e2");
		expect(describeToolCall("browser", { action: "click", ref: "@e3" }).summary).toBe("click @e3");
		expect(describeToolCall("browser", { action: "snapshot" }).summary).toBe("snapshot");
	});
});

// Mirror ProfileBrowserProvider: an explicit executable, otherwise system Chrome, then Edge.
async function canLaunchProfileBrowser(): Promise<boolean> {
	if (process.env.ARGON_BROWSER_EXECUTABLE) return true;
	for (const channel of ["chrome", "msedge"]) {
		try {
			await (await chromium.launch({ channel, headless: true })).close();
			return true;
		} catch {}
	}
	return false;
}
const browserAvailable = await canLaunchProfileBrowser();
describe.skipIf(!browserAvailable)("BrowserController end-to-end", () => {
	it("uses node-bound refs across frames and saves downloads", async () => {
		const profileDir = mkdtempSync(join(tmpdir(), "argon-browser-test-"));
		const controller = new BrowserController({
			connectOptions: { profileDir, headless: true },
			snapshotDir: profileDir,
		});
		try {
			const html = `<!doctype html><title>Test</title><input aria-label="Greeting"><button onclick="document.querySelector('input').value='clicked'">Say Hi</button><button id="one" onclick="document.body.dataset.clicked='one'">Same</button><button id="two" onclick="document.body.dataset.clicked='two'">Same</button><div style="cursor:pointer" onclick="document.body.dataset.pointer='yes'">Fake</div><iframe srcdoc="&lt;button onclick=&quot;this.textContent='Done'&quot;&gt;Inner&lt;/button&gt;"></iframe><a href="data:text/plain,hello" download="hello.txt">Download</a>`;
			const nav = await controller.navigate(`data:text/html,${encodeURIComponent(html)}`);
			const getRef = (text: string, label: string) => {
				const line = text.split("\n").find((entry) => entry.includes(label));
				const ref = line?.match(/\[ref=((?:f\d+)?e\d+)\]/)?.[1];
				if (!ref) throw new Error(`No ref for ${label}: ${text}`);
				return ref;
			};
			const greeting = getRef(nav.snapshot, 'textbox "Greeting"');
			const say = getRef(nav.snapshot, 'button "Say Hi"');
			const same = [...nav.snapshot.matchAll(/button "Same" \[ref=(e\d+)\]/g)].map((m) => m[1]!);
			expect(same).toHaveLength(2);
			await controller.fill(greeting, "Argon");
			await controller.click(say);
			expect(await controller.evaluate("el => el.value", greeting)).toBe("clicked");
			await controller.click(getRef(nav.snapshot, "Fake"));
			expect(await controller.evaluate("document.body.dataset.pointer")).toBe("yes");
			await controller.click(getRef(nav.snapshot, 'button "Inner"'));
			expect((await controller.snapshot()).snapshot).toMatch(/button "Done".*\[ref=f\d+e\d+\]/);
			expect((await controller.snapshot(undefined, undefined, 1)).snapshot).toBeTruthy();
			await controller.evaluate("document.getElementById('one').remove()");
			await controller.click(same[1]!);
			expect(await controller.evaluate("document.body.dataset.clicked")).toBe("two");
			const start = Date.now();
			await expect(controller.click(same[0]!)).rejects.toThrow("no longer exists");
			expect(Date.now() - start).toBeLessThan(3000);
			const download = getRef(nav.snapshot, 'link "Download"');
			await controller.click(download);
			expect((await controller.drainEvents()).join("\n")).toContain("Downloaded hello.txt to");
			expect(readFileSync(join(profileDir, "downloads", "hello.txt"), "utf8")).toBe("hello");
			await controller.click(download);
			expect((await controller.drainEvents()).join("\n")).toContain("hello (1).txt");
			expect(readFileSync(join(profileDir, "downloads", "hello (1).txt"), "utf8")).toBe("hello");
			expect((await controller.screenshot()).base64.length).toBeGreaterThan(100);
		} finally {
			await controller.close();
			rmSync(profileDir, { recursive: true, force: true });
		}
	}, 30_000);
});

describe("findInSnapshot", () => {
	const sample = [
		"- document:",
		'  - heading "Settings" [level=1]',
		'  - textbox "API Key" [@e1]',
		'  - button "Save" [@e2]',
		'  - link "Documentation" [@e3]',
		'  - button "Reset" [@e4]',
	].join("\n");

	it("matches case-insensitive substrings with context lines", () => {
		const res = findInSnapshot(sample, "api key", 1);
		expect(res.matches).toBe(1);
		expect(res.text).toContain('2:   - heading "Settings"');
		expect(res.text).toContain('3:   - textbox "API Key" [@e1]');
		expect(res.text).toContain('4:   - button "Save" [@e2]');
	});

	it("supports /regex/flags queries", () => {
		const res = findInSnapshot(sample, "/button.*(Save|Reset)/", 0);
		expect(res.matches).toBe(2);
		expect(res.text).toContain("---");
	});

	it("returns a clear message when nothing matches", () => {
		const res = findInSnapshot(sample, "nonexistent");
		expect(res.matches).toBe(0);
		expect(res.text).toContain("No matches found");
	});
});

describe("isReadOnlyBrowserCall (extended actions)", () => {
	it("treats find, network_detail, and webmcp_list as read-only", () => {
		expect(isReadOnlyBrowserCall("browser", { action: "find", query: "hi" })).toBe(true);
		expect(isReadOnlyBrowserCall("browser", { action: "network_detail", index: 1 })).toBe(true);
		expect(isReadOnlyBrowserCall("browser", { action: "webmcp_list" })).toBe(true);
	});

	it("requires approval for mutating actions", () => {
		expect(isReadOnlyBrowserCall("browser", { action: "new_tab" })).toBe(false);
		expect(isReadOnlyBrowserCall("browser", { action: "dialog_accept" })).toBe(false);
		expect(isReadOnlyBrowserCall("browser", { action: "route", pattern: "**/api/*" })).toBe(false);
		expect(isReadOnlyBrowserCall("browser", { action: "state_save", path: "/tmp/s.json" })).toBe(false);
		expect(isReadOnlyBrowserCall("browser", { action: "webmcp_call", toolName: "ping" })).toBe(false);
	});
});

describe("describeToolCall (browser)", () => {
	it("formats summaries for new browser actions", () => {
		expect(describeToolCall("browser", { action: "find", query: "Submit" }).summary).toBe("find Submit");
		expect(describeToolCall("browser", { action: "drag", ref: "@e1", targetRef: "@e2" }).summary).toBe(
			"drag @e1 -> @e2",
		);
		expect(describeToolCall("browser", { action: "resize", width: 1280, height: 720 }).summary).toBe("resize 1280x720");
		expect(describeToolCall("browser", { action: "network_detail", index: 3 }).summary).toBe("network_detail #3");
		expect(describeToolCall("browser", { action: "webmcp_call", toolName: "search" }).summary).toBe(
			"webmcp_call search",
		);
	});
});

describe("BrowserController CDP foreground tracking & dialogs", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	function createMockPage(url: string, title: string) {
		const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
		return {
			url: () => url,
			title: async () => title,
			isClosed: () => false,
			on(event: string, fn: (...args: unknown[]) => void) {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
			},
			off(event: string, fn: (...args: unknown[]) => void) {
				const list = handlers.get(event);
				if (!list) return;
				const idx = list.indexOf(fn);
				if (idx >= 0) list.splice(idx, 1);
			},
			emit(event: string, ...args: unknown[]) {
				for (const fn of handlers.get(event) ?? []) fn(...args);
			},
			evaluate: async () => ({ visible: false, focused: false }),
			ariaSnapshot: async () => `- document:\n  - heading "${title}"`,
			bringToFront: async () => {},
			close: async () => {},
			locator: () => ({
				ariaSnapshot: async () => `- document:\n  - heading "${title}"`,
			}),
		};
	}

	it("follows CDP /json/list foreground tab until selectTab pins one, and unpins on -1", async () => {
		const p1 = createMockPage("https://one.test/", "One");
		const p2 = createMockPage("https://two.test/", "Two");
		const ctx = {
			pages: () => [p1, p2],
			on: () => {},
		};
		const fakeProvider: BrowserProvider = {
			kind: "cdp",
			async connect() {
				return {
					kind: "cdp",
					context: ctx as never,
					browser: { contexts: () => [ctx], close: async () => {} } as never,
					cdpEndpoint: "http://127.0.0.1:9222",
					description: "mock cdp",
					async close() {},
				};
			},
		};

		let currentTop = "https://two.test/";
		vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			return new Response(JSON.stringify([{ type: "page", url: currentTop, title: "Active" }]), { status: 200 });
		});

		const controller = new BrowserController({
			provider: fakeProvider,
			connectOptions: { profileDir: "/tmp/unused", cdpEndpoint: "http://127.0.0.1:9222" },
		});

		// Initially follows /json/list[0] -> p2
		let snap = await controller.snapshot();
		expect(snap.url).toBe("https://two.test/");

		// User switches Chrome tab to p1 -> controller follows automatically
		currentTop = "https://one.test/";
		snap = await controller.snapshot();
		expect(snap.url).toBe("https://one.test/");

		// Pin p2 explicitly
		const pinned = await controller.selectTab(1);
		expect(pinned.pinned).toBe(true);
		expect(pinned.url).toBe("https://two.test/");

		// Even if Chrome foreground is p1, controller stays on pinned p2
		snap = await controller.snapshot();
		expect(snap.url).toBe("https://two.test/");

		// Unpin with -1 -> returns to foreground p1
		const unpinned = await controller.selectTab(-1);
		expect(unpinned.pinned).toBe(false);
		expect(unpinned.url).toBe("https://one.test/");

		await controller.close();
	});

	it("captures pending dialogs and supports accept/dismiss", async () => {
		const p1 = createMockPage("https://dialog.test/", "Dialog");
		const ctx = { pages: () => [p1], on: () => {} };
		const fakeProvider: BrowserProvider = {
			kind: "cdp",
			async connect() {
				return {
					kind: "cdp",
					context: ctx as never,
					description: "mock",
					async close() {},
				};
			},
		};
		const controller = new BrowserController({
			provider: fakeProvider,
			connectOptions: { profileDir: "/tmp/unused" },
		});

		await controller.snapshot();
		const accept = vi.fn(async () => {});
		const dismiss = vi.fn(async () => {});
		p1.emit("dialog", { type: () => "confirm", message: () => "Proceed?", defaultValue: () => "", accept, dismiss });

		expect(controller.getPendingDialogInfo()).toEqual({ type: "confirm", message: "Proceed?", defaultValue: "" });
		const snap = await controller.snapshot();
		expect(snap.snapshot).toContain('Pending confirm dialog: "Proceed?"');

		const msg = await controller.acceptDialog();
		expect(msg).toContain("Accepted confirm dialog");
		expect(accept).toHaveBeenCalledTimes(1);
		expect(controller.getPendingDialogInfo()).toBeNull();

		await controller.close();
	});

	it("deduplicates downloads across shared controllers and detaches listeners on close", async () => {
		const p1 = createMockPage("https://dl.test/", "DL");
		const ctx = { pages: () => [p1], on: () => {}, off: () => {} };
		const fakeProvider: BrowserProvider = {
			kind: "cdp",
			async connect() {
				return {
					kind: "cdp",
					context: ctx as never,
					description: "mock",
					async close() {},
				};
			},
		};
		const snapshotDir = mkdtempSync(join(tmpdir(), "argon-dl-test-"));
		const c1 = new BrowserController({
			provider: fakeProvider,
			connectOptions: { profileDir: "/tmp/unused" },
			snapshotDir,
		});
		const c2 = new BrowserController({
			provider: fakeProvider,
			connectOptions: { profileDir: "/tmp/unused" },
			snapshotDir,
		});

		await c1.snapshot();
		await c2.snapshot();

		const saveAs1 = vi.fn(async () => {});
		p1.emit("download", {
			suggestedFilename: () => "report.txt",
			saveAs: saveAs1,
		});

		const [e1, e2] = await Promise.all([c1.drainEvents(), c2.drainEvents()]);
		expect(saveAs1).toHaveBeenCalledTimes(1);
		expect(e1.some((line) => line.includes("Downloaded report.txt"))).toBe(true);
		expect(e2.some((line) => line.includes("Downloaded report.txt"))).toBe(true);

		// Closing c1 detaches its listeners so subsequent downloads only notify c2.
		await c1.close();
		const saveAs2 = vi.fn(async () => {});
		p1.emit("download", {
			suggestedFilename: () => "second.txt",
			saveAs: saveAs2,
		});

		const [e1After, e2After] = await Promise.all([c1.drainEvents(), c2.drainEvents()]);
		expect(saveAs2).toHaveBeenCalledTimes(1);
		expect(e1After).toEqual([]);
		expect(e2After.some((line) => line.includes("Downloaded second.txt"))).toBe(true);

		await c2.close();
	});

	it("caps queued console error events and clears pending events on close", async () => {
		const p1 = createMockPage("https://err.test/", "Err");
		const ctx = { pages: () => [p1], on: () => {}, off: () => {} };
		const fakeProvider: BrowserProvider = {
			kind: "cdp",
			async connect() {
				return {
					kind: "cdp",
					context: ctx as never,
					description: "mock",
					async close() {},
				};
			},
		};
		const controller = new BrowserController({
			provider: fakeProvider,
			connectOptions: { profileDir: "/tmp/unused" },
		});

		await controller.snapshot();
		for (let i = 1; i <= 100; i++) {
			p1.emit("console", { type: () => "error", text: () => `boom ${i}` });
		}

		const events = await controller.drainEvents();
		expect(events).toEqual([
			"Console error: boom 1",
			"Console error: boom 2",
			"Console error: boom 3",
			"… and 97 more console errors (use console)",
		]);

		p1.emit("console", { type: () => "error", text: () => "leftover" });
		await controller.close();
		expect(await controller.drainEvents()).toEqual([]);
	});
});
