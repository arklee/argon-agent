import type { DesktopOverlaysBridge } from "@argon/shared";

export function overlaysSupported() {
	return (
		process.platform === "darwin" ||
		process.platform === "win32" ||
		process.env.ARGON_EXPERIMENTAL_DESKTOP_OVERLAYS === "1"
	);
}

export function isOverlayId(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

export function overlayId(value: unknown) {
	if (!isOverlayId(value)) throw new TypeError("Invalid overlay ID");
	return value;
}

function pair(value: unknown, first: string, second: string): [number, number] {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid overlay geometry");
	const fields = value as Record<string, unknown>;
	const a = fields[first];
	const b = fields[second];
	if (typeof a !== "number" || typeof b !== "number" || !Number.isFinite(a) || !Number.isFinite(b))
		throw new TypeError("Invalid overlay geometry");
	return [Math.round(a), Math.round(b)];
}

export function overlaySize(value: unknown) {
	const [width, height] = pair(value, "width", "height");
	return { width, height };
}

export function overlayPoint(value: unknown) {
	const [x, y] = pair(value, "x", "y");
	return { x, y };
}

export function overlayIgnore(value: unknown) {
	if (typeof value !== "boolean") throw new TypeError("Invalid overlay mouse setting");
	return value;
}

export function overlayTrayState(value: unknown) {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid overlay tray state");
	const { available, shown } = value as Record<string, unknown>;
	if (typeof available !== "boolean" || typeof shown !== "boolean") throw new TypeError("Invalid overlay tray state");
	return { available, shown };
}

export function overlayBridge(
	ipc: Pick<Electron.IpcRenderer, "send" | "invoke" | "on" | "removeListener">,
): DesktopOverlaysBridge {
	return {
		capabilities: () => ipc.invoke("argon:overlays:capabilities"),
		place: async (id, size) => ipc.invoke("argon:overlays:place", overlayId(id), overlaySize(size)),
		resize: async (id, size) => ipc.invoke("argon:overlays:resize", overlayId(id), overlaySize(size)),
		moveTo: (id, point) => ipc.send("argon:overlays:moveTo", overlayId(id), overlayPoint(point)),
		commit: (id) => ipc.send("argon:overlays:commit", overlayId(id)),
		setIgnoreMouse: (id, ignore) => ipc.send("argon:overlays:setIgnoreMouse", overlayId(id), overlayIgnore(ignore)),
		setTrayState: (state) => ipc.send("argon:overlays:setTrayState", overlayTrayState(state)),
		onVacancy: (listener) => {
			const notify = () => listener();
			ipc.on("argon:overlays:vacancy", notify);
			return () => ipc.removeListener("argon:overlays:vacancy", notify);
		},
		onTrayToggle: (listener) => {
			const toggle = () => listener();
			ipc.on("argon:overlays:tray-toggle", toggle);
			return () => {
				ipc.removeListener("argon:overlays:tray-toggle", toggle);
			};
		},
		showMain: () => ipc.send("argon:overlays:showMain"),
	};
}
