import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { App, BrowserWindow, Rectangle, Screen } from "electron";

export interface WindowState {
	bounds: Rectangle;
	maximized: boolean;
}

export function readWindowState(path: string): WindowState | undefined {
	try {
		const state = JSON.parse(readFileSync(path, "utf8"));
		const bounds = state?.bounds;
		if (
			!bounds ||
			![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isSafeInteger) ||
			bounds.width <= 0 ||
			bounds.height <= 0 ||
			typeof state.maximized !== "boolean"
		)
			return undefined;
		return { bounds, maximized: state.maximized };
	} catch {
		return undefined;
	}
}

/** Keep the entire window in one work area, including after a monitor or scale change. */
export function fitWindowBounds(saved: Rectangle | undefined, areas: readonly Rectangle[]): Rectangle {
	const primary = areas[0];
	if (!primary) throw new Error("No display work area available");
	const bounds = saved ?? { x: primary.x, y: primary.y, width: 1200, height: 820 };
	let area = primary;
	let largest = 0;
	for (const candidate of areas) {
		const overlap =
			Math.max(0, Math.min(bounds.x + bounds.width, candidate.x + candidate.width) - Math.max(bounds.x, candidate.x)) *
			Math.max(0, Math.min(bounds.y + bounds.height, candidate.y + candidate.height) - Math.max(bounds.y, candidate.y));
		if (overlap > largest) {
			largest = overlap;
			area = candidate;
		}
	}
	const width = Math.min(area.width, Math.max(760, bounds.width));
	const height = Math.min(area.height, Math.max(540, bounds.height));
	const center = !saved || largest === 0;
	return {
		x: center
			? Math.round(area.x + (area.width - width) / 2)
			: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
		y: center
			? Math.round(area.y + (area.height - height) / 2)
			: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)),
		width,
		height,
	};
}

export function displayWorkAreas(screen: Screen): Rectangle[] {
	const primary = screen.getPrimaryDisplay();
	return [
		primary.workArea,
		...screen
			.getAllDisplays()
			.filter((display) => display.id !== primary.id)
			.map((display) => display.workArea),
	];
}

export function trackWindowState(
	window: BrowserWindow,
	screen: Screen,
	app: App,
	path: string,
	initial: WindowState,
): void {
	let state = initial;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const capture = () => {
		if (window.isDestroyed() || window.isMinimized() || window.isFullScreen()) return;
		state = { bounds: window.getNormalBounds(), maximized: window.isMaximized() };
	};
	const flush = () => {
		clearTimeout(timer);
		capture();
		try {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(`${path}.tmp`, `${JSON.stringify(state)}\n`, { mode: 0o600 });
			renameSync(`${path}.tmp`, path);
		} catch (error) {
			console.error("Could not save window state", error);
		}
	};
	const schedule = () => {
		capture();
		clearTimeout(timer);
		timer = setTimeout(flush, 250);
	};
	const refit = () => {
		if (window.isDestroyed() || window.isMinimized() || window.isFullScreen() || window.isMaximized()) return;
		const current = window.getBounds();
		const bounds = fitWindowBounds(current, displayWorkAreas(screen));
		window.setMinimumSize(Math.min(760, bounds.width), Math.min(540, bounds.height));
		if (Object.keys(bounds).some((key) => bounds[key as keyof Rectangle] !== current[key as keyof Rectangle]))
			window.setBounds(bounds);
		schedule();
	};
	window.on("resize", schedule);
	window.on("move", schedule);
	window.on("maximize", schedule);
	window.on("unmaximize", schedule);
	window.on("unmaximize", refit);
	window.on("restore", refit);
	window.on("leave-full-screen", refit);
	window.on("close", flush);
	app.on("before-quit", flush);
	screen.on("display-added", refit);
	screen.on("display-removed", refit);
	screen.on("display-metrics-changed", refit);
	window.on("closed", () => {
		clearTimeout(timer);
		app.removeListener("before-quit", flush);
		screen.removeListener("display-added", refit);
		screen.removeListener("display-removed", refit);
		screen.removeListener("display-metrics-changed", refit);
	});
}
