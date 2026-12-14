import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { overlayBridge, overlayId, overlaysSupported } from "../src/overlay-bridge.ts";
import {
	clampOverlay,
	overlayArea,
	overlayFrameId,
	placeOverlay,
	readOverlayPositions,
	registerOverlays,
	resizeOverlay,
	snapOverlay,
} from "../src/overlays.ts";

const primary = { x: 0, y: 25, width: 1440, height: 875 };
const left = { x: -1920, y: 0, width: 1920, height: 1080 };
const areas = [primary, left];
const size = { width: 120, height: 100 };

describe("overlay geometry", () => {
	it.each([
		[24, 100, 0, 100],
		[1296, 100, 1320, 100],
		[100, 49, 100, 25],
		[100, 776, 100, 800],
		[12, 40, 0, 25],
		[1310, 795, 1320, 800],
		[25, 775, 25, 775],
		[-100, 1000, 0, 800],
	])("snaps (%i, %i) to (%i, %i)", (x, y, expectedX, expectedY) => {
		expect(snapOverlay({ x, y, ...size }, primary)).toEqual({ x: expectedX, y: expectedY, ...size });
	});
	it("preserves oversized windows and anchors them at the work area origin", () => {
		const bounds = { x: -10, y: 50, width: 1600, height: 900 };
		expect(snapOverlay(bounds, primary)).toEqual({ ...bounds, x: 0, y: 25 });
	});
	it("uses primary work area insets and limits size before positioning", () => {
		expect(placeOverlay({ width: 900, height: -1 }, undefined, areas)).toEqual({
			x: 936,
			y: 852,
			width: 480,
			height: 24,
		});
		expect(clampOverlay({ x: 1000, y: -100, width: 500, height: 800 }, primary)).toEqual({
			x: 960,
			y: 25,
			width: 480,
			height: 560,
		});
	});
	it("restores to the largest overlap or nearest disconnected edge", () => {
		expect(overlayArea({ x: -90, y: 50, ...size }, areas)).toBe(left);
		expect(placeOverlay(size, { x: -3000, y: 1200 }, areas)).toEqual({ x: -1920, y: 980, ...size });
		expect(placeOverlay(size, { x: 1430, y: 890 }, areas)).toEqual({ x: 1320, y: 800, ...size });
	});
	it("anchors the bottom centre after size limits, then clamps", () => {
		expect(resizeOverlay({ x: 400, y: 500, ...size }, { width: 700, height: 200 }, areas)).toEqual({
			x: 220,
			y: 400,
			width: 480,
			height: 200,
		});
		expect(resizeOverlay({ x: 0, y: 25, ...size }, { width: 220, height: 300 }, areas)).toEqual({
			x: 0,
			y: 25,
			width: 220,
			height: 300,
		});
	});
});

describe("overlay bridge", () => {
	it("gates experimental platforms on the explicit flag", () => {
		vi.stubEnv("ARGON_EXPERIMENTAL_DESKTOP_OVERLAYS", "0");
		expect(overlaysSupported()).toBe(process.platform === "darwin" || process.platform === "win32");
		vi.stubEnv("ARGON_EXPERIMENTAL_DESKTOP_OVERLAYS", "1");
		expect(overlaysSupported()).toBe(true);
	});
	it("accepts only exact frame names and bounded IDs", () => {
		for (const id of ["A:9_-.", "a".repeat(128)]) expect(overlayFrameId(`argon-overlay:${id}`)).toBe(id);
		for (const id of ["", "_bad", "a/b", "a\n", "a ", "a".repeat(129)]) {
			expect(overlayFrameId(`argon-overlay:${id}`)).toBeUndefined();
			expect(() => overlayId(id)).toThrow();
		}
		expect(overlayFrameId("argon-surface:test")).toBeUndefined();
		expect(() => overlayId(42)).toThrow();
	});
	it("validates tray state and forwards toggles without exposing IPC events", () => {
		const ipc = Object.assign(new EventEmitter(), { send: vi.fn(), invoke: vi.fn() });
		const bridge = overlayBridge(ipc);
		for (const value of [null, [], {}, { available: 1, shown: true }, { available: true, shown: "false" }])
			expect(() => bridge.setTrayState?.(value as never)).toThrow();
		expect(ipc.send).not.toHaveBeenCalled();
		const state = { available: true, shown: false };
		bridge.setTrayState?.(state);
		expect(ipc.send).toHaveBeenCalledWith("argon:overlays:setTrayState", state);
		const listener = vi.fn();
		const unsubscribe = bridge.onTrayToggle?.(listener);
		ipc.emit("argon:overlays:tray-toggle", {});
		unsubscribe?.();
		ipc.emit("argon:overlays:tray-toggle", {});
		expect(listener.mock.calls).toEqual([[]]);
	});
	it("rejects invalid arguments before IPC and sends integer DIPs", async () => {
		const ipc = Object.assign(new EventEmitter(), { send: vi.fn(), invoke: vi.fn() });
		const bridge = overlayBridge(ipc);
		await expect(bridge.place("a", { width: NaN, height: 1 })).rejects.toThrow();
		await expect(bridge.resize("a", { width: 1, height: Infinity })).rejects.toThrow();
		expect(() => bridge.commit("!")).toThrow();
		expect(() => bridge.moveTo("a", { x: -Infinity, y: 0 })).toThrow();
		expect(() => bridge.moveTo("a", null as never)).toThrow();
		expect(() => bridge.setIgnoreMouse("a", 1 as never)).toThrow();
		expect(ipc.send).not.toHaveBeenCalled();
		expect(ipc.invoke).not.toHaveBeenCalled();
		bridge.moveTo("a", { x: -2.1, y: 9.6 });
		expect(ipc.send).toHaveBeenCalledWith("argon:overlays:moveTo", "a", { x: -2, y: 10 });
	});
});

function fakeWindow() {
	const webContents = Object.assign(new EventEmitter(), {
		send: vi.fn(),
		setWindowOpenHandler: vi.fn(),
		setBackgroundThrottling: vi.fn(),
		isDestroyed: () => false,
	});
	let bounds = { x: 45, y: 90, ...size };
	const window = Object.assign(new EventEmitter(), {
		webContents,
		setAlwaysOnTop: vi.fn(),
		setVisibleOnAllWorkspaces: vi.fn(),
		isDestroyed: () => false,
		getBounds: () => bounds,
		setBounds: vi.fn((next: typeof bounds) => {
			bounds = next;
		}),
		showInactive: vi.fn(),
		destroy: vi.fn(() => window.emit("closed")),
	});
	return window;
}

let directory: string | undefined;
afterEach(() => {
	vi.unstubAllEnvs();
	if (directory) rmSync(directory, { recursive: true, force: true });
	directory = undefined;
});

it("enforces owner, capacity and lifetime and persists only valid committed positions", () => {
	vi.stubEnv("ARGON_EXPERIMENTAL_DESKTOP_OVERLAYS", "1");
	directory = mkdtempSync(join(tmpdir(), "argon-overlay-"));
	const path = join(directory, "overlays.json");
	writeFileSync(path, JSON.stringify({ bad: { x: "0", y: 1 }, a: { x: 50, y: 60 } }));
	const parent = fakeWindow();
	const ipcMain = Object.assign(new EventEmitter(), { handle: vi.fn() });
	const display = { id: 1, workArea: primary };
	const screen = Object.assign(new EventEmitter(), {
		getPrimaryDisplay: () => display,
		getAllDisplays: () => [display],
		getDisplayNearestPoint: () => display,
	});
	const focus = vi.fn();
	const owner = { senderFrame: parent.webContents };
	const updateTray = vi.fn();
	const registry = registerOverlays(
		{ app: { getPath: () => directory }, ipcMain, screen } as unknown as typeof import("electron"),
		(event) => {
			if (!Object.is(event.senderFrame, owner.senderFrame)) throw new Error("Unauthorized");
		},
		focus,
		{ warn: vi.fn() },
		updateTray,
	);
	registry?.attach(parent as unknown as BrowserWindow);
	const channel = "argon:overlays:setTrayState";
	const state = { available: true, shown: true };
	ipcMain.emit(channel, {}, state);
	ipcMain.emit(channel, owner, { available: true, shown: 1 });
	expect(updateTray).not.toHaveBeenCalled();
	ipcMain.emit(channel, owner, state);
	ipcMain.emit(channel, owner, state);
	expect(updateTray).toHaveBeenCalledExactlyOnceWith(state);
	parent.webContents.emit("render-process-gone");
	expect(updateTray).toHaveBeenLastCalledWith({ available: false, shown: false });
	ipcMain.emit(channel, owner, state);
	const children = ["a", "b", "c"].map((id) => {
		const frameName = `argon-overlay:${id}`;
		expect(registry?.open(frameName)).toMatchObject({
			action: "allow",
			overrideBrowserWindowOptions: { show: false, webPreferences: { sandbox: true, preload: undefined } },
		});
		const child = fakeWindow();
		parent.webContents.emit("did-create-window", child, { url: "about:blank", frameName });
		expect(registry?.open(frameName).action).toBe("deny");
		if (process.platform === "darwin")
			expect(child.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
				visibleOnFullScreen: true,
				skipTransformProcessType: true,
			});
		else expect(child.setVisibleOnAllWorkspaces).not.toHaveBeenCalled();
		return child;
	});
	expect(registry?.open("argon-overlay:d").action).toBe("deny");
	expect(parent.webContents.setBackgroundThrottling).toHaveBeenCalledWith(false);

	const place = ipcMain.handle.mock.calls.find(([name]) => name === "argon:overlays:place")?.[1];
	expect(() => place(children[0], "a", size)).toThrow("Unauthorized");
	expect(() => place(owner, "unknown", size)).toThrow();
	expect(() => place(owner, "a", { width: Infinity, height: 5 })).toThrow();
	expect(place(owner, "a", size)).toEqual({ x: 50, y: 60, ...size });
	ipcMain.emit("argon:overlays:showMain", children[0]);
	expect(focus).not.toHaveBeenCalled();
	ipcMain.emit("argon:overlays:moveTo", owner, "a", { x: 1500, y: 90 });
	expect(children[0]?.getBounds()).toEqual({ x: 1320, y: 90, ...size });
	expect(readOverlayPositions(path).get("a")).toEqual({ x: 50, y: 60 });
	ipcMain.emit("argon:overlays:moveTo", owner, "a", { x: 1300, y: 90 });
	expect(children[0]?.getBounds().x).toBe(1300);
	ipcMain.emit("argon:overlays:commit", owner, "a");
	expect(children[0]?.getBounds().x).toBe(1320);
	expect(readOverlayPositions(path)).toEqual(new Map([["a", { x: 1320, y: 90 }]]));
	parent.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
	expect(updateTray).toHaveBeenLastCalledWith(state);
	expect(children[0]?.destroy).not.toHaveBeenCalled();
	children[2]?.destroy();
	expect(parent.webContents.send).toHaveBeenCalledWith("argon:overlays:vacancy");
	expect(registry?.open("argon-overlay:d").action).toBe("allow");
	parent.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
	expect(updateTray).toHaveBeenLastCalledWith({ available: false, shown: false });
	for (const child of children) expect(child.destroy).toHaveBeenCalledOnce();
	expect(parent.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
	expect(registry?.open("argon-overlay:a").action).toBe("allow");
});
