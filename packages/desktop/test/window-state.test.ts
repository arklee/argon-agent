import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { App, BrowserWindow, Screen } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fitWindowBounds, readWindowState, trackWindowState } from "../src/window-state.ts";

const primary = { x: 0, y: 25, width: 1440, height: 875 };
const secondary = { x: -1920, y: 0, width: 1920, height: 1080 };
const directories: string[] = [];
function statePath() {
	const directory = mkdtempSync(join(tmpdir(), "argon-window-"));
	directories.push(directory);
	return join(directory, "window-state.json");
}
afterEach(() => {
	vi.useRealTimers();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("window restoration", () => {
	it("centers the default size on the primary work area", () => {
		expect(fitWindowBounds(undefined, [primary])).toEqual({ x: 120, y: 53, width: 1200, height: 820 });
	});
	it("preserves valid negative coordinates on a secondary monitor", () => {
		const bounds = { x: -1700, y: 100, width: 1200, height: 820 };
		expect(fitWindowBounds(bounds, [primary, secondary])).toEqual(bounds);
	});
	it("moves a disconnected monitor's window to the primary monitor", () => {
		expect(fitWindowBounds({ x: -1700, y: 100, width: 1200, height: 820 }, [primary])).toEqual({
			x: 120,
			y: 53,
			width: 1200,
			height: 820,
		});
	});
	it("fits oversized and partially offscreen windows into the changed work area", () => {
		expect(fitWindowBounds({ x: 1300, y: 800, width: 2000, height: 1200 }, [primary])).toEqual(primary);
	});
	it("can fit a display smaller than the usual minimum window size", () => {
		const small = { x: 0, y: 0, width: 640, height: 480 };
		expect(fitWindowBounds(undefined, [small])).toEqual(small);
	});
	it("falls back for missing, malformed, or invalid saved state", () => {
		const path = statePath();
		expect(readWindowState(path)).toBeUndefined();
		for (const value of ["{", "null", JSON.stringify({ bounds: { ...primary, width: -1 }, maximized: false })]) {
			writeFileSync(path, value);
			expect(readWindowState(path)).toBeUndefined();
		}
	});
	it("flushes on quit and retains normal bounds and maximization while minimized", () => {
		vi.useFakeTimers();
		const path = statePath();
		const bounds = { x: 100, y: 100, width: 1000, height: 700 };
		let maximized = false;
		let minimized = false;
		const window = Object.assign(new EventEmitter(), {
			isDestroyed: () => false,
			isMinimized: () => minimized,
			isFullScreen: () => false,
			isMaximized: () => maximized,
			getNormalBounds: () => bounds,
		});
		const app = new EventEmitter();
		const screen = new EventEmitter();
		trackWindowState(window as unknown as BrowserWindow, screen as Screen, app as App, path, {
			bounds,
			maximized: false,
		});
		maximized = true;
		window.emit("maximize");
		minimized = true;
		app.emit("before-quit");
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ bounds, maximized: true });
		expect(readWindowState(path)).toEqual({ bounds, maximized: true });
		window.emit("closed");
		expect(screen.listenerCount("display-removed")).toBe(0);
		expect(app.listenerCount("before-quit")).toBe(0);
	});
	it("refits a running window after monitor removal and saves the corrected bounds", () => {
		vi.useFakeTimers();
		const path = statePath();
		let bounds = { x: -1700, y: 100, width: 1200, height: 820 };
		const window = Object.assign(new EventEmitter(), {
			isDestroyed: () => false,
			isMinimized: () => false,
			isFullScreen: () => false,
			isMaximized: () => false,
			getBounds: () => bounds,
			getNormalBounds: () => bounds,
			setMinimumSize: vi.fn(),
			setBounds: (next: typeof bounds) => {
				bounds = next;
			},
		});
		const app = new EventEmitter();
		const screen = Object.assign(new EventEmitter(), {
			getPrimaryDisplay: () => ({ id: 1, workArea: primary }),
			getAllDisplays: () => [{ id: 1, workArea: primary }],
		});
		trackWindowState(window as unknown as BrowserWindow, screen as unknown as Screen, app as App, path, {
			bounds,
			maximized: false,
		});
		screen.emit("display-removed");
		expect(bounds).toEqual({ x: 120, y: 53, width: 1200, height: 820 });
		vi.advanceTimersByTime(250);
		expect(readWindowState(path)?.bounds).toEqual(bounds);
		window.emit("closed");
	});
});
