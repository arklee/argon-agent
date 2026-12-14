import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DesktopOverlayCapabilities } from "@argon/shared";
import type { BrowserWindow, Point, Rectangle, Size } from "electron";
import {
	isOverlayId,
	overlayId,
	overlayIgnore,
	overlayPoint,
	overlaySize,
	overlaysSupported,
	overlayTrayState,
} from "./overlay-bridge.ts";
import { displayWorkAreas } from "./window-state.ts";

const capabilities: DesktopOverlayCapabilities = {
	// Experimental Linux windows may render opaque without a compositor.
	transparent: true,
	clickThrough: process.platform === "darwin" || process.platform === "win32",
	maxOpen: 3,
	maxSize: { width: 480, height: 560 },
};

export function overlayFrameId(name: string) {
	const prefix = "argon-overlay:";
	if (!name.startsWith(prefix)) return;
	const id = name.slice(prefix.length);
	return isOverlayId(id) ? id : undefined;
}

function clamp(value: number, min: number, max: number) {
	return Math.min(max, Math.max(min, Math.round(value)));
}

function limitSize(size: Size) {
	return {
		width: clamp(size.width, 24, capabilities.maxSize.width),
		height: clamp(size.height, 24, capabilities.maxSize.height),
	};
}

// Prefer the largest intersection, then the shortest gap between rectangles.
export function overlayArea(bounds: Rectangle, areas: readonly Rectangle[]) {
	let best = areas[0];
	if (!best) throw new Error("No display work area available");
	let largest = 0;
	let nearest = Infinity;
	for (const area of areas) {
		const dx = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
		const dy = Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y);
		const overlap = Math.max(0, dx) * Math.max(0, dy);
		const gap = Math.hypot(Math.min(0, dx), Math.min(0, dy));
		if (overlap > largest || (overlap === largest && gap < nearest)) {
			best = area;
			largest = overlap;
			nearest = gap;
		}
	}
	return best;
}

export function clampOverlay(bounds: Rectangle, area: Rectangle): Rectangle {
	const size = limitSize(bounds);
	const width = Math.min(area.width, size.width);
	const height = Math.min(area.height, size.height);
	return {
		x: clamp(bounds.x, area.x, area.x + area.width - width),
		y: clamp(bounds.y, area.y, area.y + area.height - height),
		width,
		height,
	};
}

export function snapOverlay(bounds: Rectangle, area: Rectangle, threshold = 24): Rectangle {
	function snap(position: number, start: number, end: number) {
		if (end <= start || position <= start) return start;
		if (position >= end) return end;
		const nearest = position - start <= end - position ? start : end;
		return Math.abs(position - nearest) <= threshold ? nearest : position;
	}
	return {
		...bounds,
		x: snap(bounds.x, area.x, area.x + area.width - bounds.width),
		y: snap(bounds.y, area.y, area.y + area.height - bounds.height),
	};
}

export function placeOverlay(size: Size, saved: Point | undefined, areas: readonly Rectangle[]) {
	const primary = areas[0];
	if (!primary) throw new Error("No display work area available");
	const { width, height } = limitSize(size);
	const point = saved ?? { x: primary.x + primary.width - width - 24, y: primary.y + primary.height - height - 24 };
	const bounds = { ...point, width, height };
	return clampOverlay(bounds, saved ? overlayArea(bounds, areas) : primary);
}

export function resizeOverlay(current: Rectangle, size: Size, areas: readonly Rectangle[]) {
	const { width, height } = limitSize(size);
	const bounds = {
		x: Math.round(current.x + (current.width - width) / 2),
		y: current.y + current.height - height,
		width,
		height,
	};
	return clampOverlay(bounds, overlayArea(bounds, areas));
}

export function readOverlayPositions(path: string) {
	const positions = new Map<string, Point>();
	try {
		const data = JSON.parse(readFileSync(path, "utf8"));
		if (data && typeof data === "object" && !Array.isArray(data)) {
			for (const id of Object.keys(data)) {
				const point = data[id];
				if (isOverlayId(id) && Number.isSafeInteger(point?.x) && Number.isSafeInteger(point?.y))
					positions.set(id, { x: point.x, y: point.y });
			}
		}
	} catch {
		// Missing or malformed files use default placement.
	}
	return positions;
}

export function registerOverlays(
	{ app, ipcMain, screen }: Pick<typeof import("electron"), "app" | "ipcMain" | "screen">,
	checkSender: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void,
	focusWindow: () => void,
	log: { warn(message: string, error: unknown): void },
	updateTray: (state: ReturnType<typeof overlayTrayState>) => void,
) {
	if (!overlaysSupported()) return;
	const children = new Map<string, BrowserWindow>();
	const path = join(app.getPath("userData"), "overlays.json");
	const positions = readOverlayPositions(path);
	const areas = () => displayWorkAreas(screen);
	let quitting = false;

	function authorize(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) {
		checkSender(event);
		if (quitting || !overlaysSupported()) throw new Error("Overlays unavailable");
	}
	function lookup(id: unknown) {
		const child = children.get(overlayId(id));
		if (!child || child.isDestroyed()) throw new Error("Unknown overlay ID");
		return child;
	}
	ipcMain.handle("argon:overlays:capabilities", (event) => {
		authorize(event);
		return capabilities;
	});
	ipcMain.handle("argon:overlays:place", (event, id: unknown, size: unknown) => {
		authorize(event);
		const key = overlayId(id);
		const child = lookup(key);
		const bounds = placeOverlay(overlaySize(size), positions.get(key), areas());
		child.setBounds(bounds);
		child.showInactive();
		return bounds;
	});
	ipcMain.handle("argon:overlays:resize", (event, id: unknown, size: unknown) => {
		authorize(event);
		const child = lookup(id);
		const bounds = resizeOverlay(child.getBounds(), overlaySize(size), areas());
		child.setBounds(bounds);
		return bounds;
	});
	// One-way IPC cannot propagate exceptions back to the caller.
	function listen(method: string, run: (id: unknown, arg: unknown) => void) {
		ipcMain.on(`argon:overlays:${method}`, (event, id: unknown, arg: unknown) => {
			try {
				authorize(event);
				run(id, arg);
			} catch (error) {
				log.warn(`Overlay ${method} failed`, error);
			}
		});
	}
	let trayState = { available: false, shown: false };
	function setTrayState(state: typeof trayState) {
		if (trayState.available === state.available && trayState.shown === state.shown) return;
		trayState = state;
		updateTray(state);
	}
	listen("setTrayState", (value) => setTrayState(overlayTrayState(value)));
	listen("showMain", focusWindow);
	listen("moveTo", (id, value) => {
		const child = lookup(id);
		const point = overlayPoint(value);
		const area = screen.getDisplayNearestPoint({
			x: clamp(point.x, -2147483648, 2147483647),
			y: clamp(point.y, -2147483648, 2147483647),
		}).workArea;
		child.setBounds(clampOverlay({ ...child.getBounds(), ...point }, area));
	});
	listen("commit", (id) => {
		const key = overlayId(id);
		const child = lookup(key);
		const bounds = child.getBounds();
		const snapped = snapOverlay(bounds, overlayArea(bounds, areas()));
		const { x, y } = snapped;
		if (x !== bounds.x || y !== bounds.y) child.setBounds(snapped);
		positions.set(key, { x, y });
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(`${path}.tmp`, `${JSON.stringify(Object.fromEntries(positions))}\n`, { mode: 0o600 });
		renameSync(`${path}.tmp`, path);
	});
	listen("setIgnoreMouse", (id, value) => {
		const child = lookup(id);
		const ignore = overlayIgnore(value);
		if (capabilities.clickThrough) child.setIgnoreMouseEvents(ignore, { forward: true });
	});

	function closeAll() {
		setTrayState({ available: false, shown: false });
		for (const child of children.values()) if (!child.isDestroyed()) child.destroy();
	}
	function available(id: string | undefined) {
		return id && !quitting && overlaysSupported() && children.size < capabilities.maxOpen && !children.has(id);
	}
	function attach(parent: BrowserWindow) {
		const contents = parent.webContents;
		contents.on("did-create-window", (child, details) => {
			const id = overlayFrameId(details.frameName);
			if (!id || !available(id) || details.url !== "about:blank") {
				child.destroy();
				return;
			}
			children.set(id, child);
			child.once("closed", () => {
				children.delete(id);
				if (contents.isDestroyed()) return;
				if (!children.size) contents.setBackgroundThrottling(true);
				if (!quitting) contents.send("argon:overlays:vacancy");
			});
			child.webContents.on("will-navigate", (event) => event.preventDefault());
			child.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
			child.setAlwaysOnTop(true, "floating");
			// Electron otherwise calls DockHide for the entire app, not just this window.
			if (process.platform === "darwin")
				child.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
			if (children.size === 1) contents.setBackgroundThrottling(false);
		});
		contents.on("did-start-navigation", (event) => {
			if (event.isMainFrame && !event.isSameDocument) closeAll();
		});
		contents.on("render-process-gone", closeAll);
		const refit = () => {
			if (!children.size) return;
			const displays = areas();
			for (const child of children.values()) {
				const bounds = child.getBounds();
				child.setBounds(clampOverlay(bounds, overlayArea(bounds, displays)));
			}
		};
		screen.on("display-removed", refit);
		screen.on("display-metrics-changed", refit);
		parent.once("closed", () => {
			screen.removeListener("display-removed", refit);
			screen.removeListener("display-metrics-changed", refit);
			closeAll();
		});
	}
	function open(frameName: string): Electron.WindowOpenHandlerResponse {
		if (!available(overlayFrameId(frameName))) return { action: "deny" };
		return {
			action: "allow",
			overrideBrowserWindowOptions: {
				frame: false,
				transparent: capabilities.transparent,
				backgroundColor: "#00000000",
				hasShadow: false,
				resizable: false,
				minimizable: false,
				maximizable: false,
				fullscreenable: false,
				skipTaskbar: true,
				focusable: false,
				alwaysOnTop: true,
				show: false,
				width: 120,
				height: 120,
				// Electron 45 makeWebPreferences inherits only security flags (no preload), then applies these overrides.
				webPreferences: { preload: undefined, sandbox: true, contextIsolation: true, nodeIntegration: false },
			},
		};
	}
	return {
		attach,
		open,
		quit() {
			quitting = true;
			closeAll();
		},
	};
}
