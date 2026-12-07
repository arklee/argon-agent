import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
	acquireSharedBrowser,
	annotateAriaSnapshot,
	BrowserController,
	type BrowserProvider,
	CdpBrowserProvider,
	ChromeExtensionBrowserProvider,
	ExtensionBridgeServer,
	findInSnapshot,
	isReadOnlyBrowserCall,
} from "../src/browser/index.ts";
import { describeToolCall } from "../src/tool-display.ts";

describe("annotateAriaSnapshot", () => {
	it("assigns sequential refs to interactive elements and tracks duplicate role/name pairs", () => {
		const raw = [
			"- document:",
			'  - heading "Welcome" [level=1]',
			'  - textbox "Email"',
			'  - button "Submit"',
			'  - button "Submit"',
			'  - link "Forgot password?"',
		].join("\n");

		const res = annotateAriaSnapshot(raw);
		expect(res.truncated).toBe(false);
		expect(res.refs.size).toBe(4);
		expect(res.refs.get("@e1")).toEqual({ ref: "@e1", role: "textbox", name: "Email", nth: 0 });
		expect(res.refs.get("@e2")).toEqual({ ref: "@e2", role: "button", name: "Submit", nth: 0 });
		expect(res.refs.get("@e3")).toEqual({ ref: "@e3", role: "button", name: "Submit", nth: 1 });
		expect(res.refs.get("@e4")).toEqual({ ref: "@e4", role: "link", name: "Forgot password?", nth: 0 });
		expect(res.text).toContain('textbox "Email" [@e1]');
		expect(res.text).toContain('button "Submit" [@e2]');
		expect(res.text).toContain('button "Submit" [@e3]');
		expect(res.text).not.toContain('heading "Welcome" [@e');
	});

	it("truncates snapshots exceeding maxChars", () => {
		const raw = Array.from({ length: 50 }, (_, i) => `  - button "Action ${i}"`).join("\n");
		const res = annotateAriaSnapshot(raw, 120);
		expect(res.truncated).toBe(true);
		expect(res.text).toContain("snapshot truncated at 120 chars");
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

describe("BrowserController end-to-end", () => {
	it("navigates, snapshots, fills, clicks, captures console & screenshot in headless Chrome", async () => {
		const profileDir = mkdtempSync(join(tmpdir(), "argon-browser-test-"));
		const controller = new BrowserController({
			connectOptions: { profileDir, headless: true },
		});
		try {
			const html = [
				"<!doctype html><html><head><title>Argon Browser Test</title></head><body>",
				'<input aria-label="Greeting" />',
				"<button onclick=\"const v=document.querySelector('input').value; document.getElementById('out').textContent='Hello '+v; console.log('clicked:'+v);\">Say Hi</button>",
				'<div id="out"></div>',
				"</body></html>",
			].join("");

			const nav = await controller.navigate(`data:text/html,${encodeURIComponent(html)}`);
			expect(nav.title).toBe("Argon Browser Test");
			expect(nav.snapshot).toContain('textbox "Greeting" [@e1]');
			expect(nav.snapshot).toContain('button "Say Hi" [@e2]');

			await controller.fill("@e1", "Argon");
			await controller.click("@e2");

			const snap = await controller.snapshot();
			expect(snap.snapshot).toContain("Hello Argon");

			const logs = controller.getConsoleLogs();
			expect(logs.some((l) => l.text === "clicked:Argon")).toBe(true);

			const shot = await controller.screenshot();
			expect(shot.mimeType).toBe("image/png");
			expect(shot.base64.length).toBeGreaterThan(100);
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
			emit(event: string, ...args: unknown[]) {
				for (const fn of handlers.get(event) ?? []) fn(...args);
			},
			evaluate: async () => ({ visible: false, focused: false }),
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
});
