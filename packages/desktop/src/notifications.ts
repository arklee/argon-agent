import type { DesktopNotificationTarget } from "@argon/shared";
import { type BrowserWindow, ipcMain, Notification } from "electron";
import { notificationId, notificationInput } from "./notification-bridge.ts";

const LIMIT = 64;
export function registerNotifications(
	checkSender: (event: Electron.IpcMainInvokeEvent) => void,
	focusWindow: () => void,
	getWindow: () => BrowserWindow | undefined,
) {
	const active = new Map<string, Notification>();
	const pending: { id: string; seq: number; target?: DesktopNotificationTarget }[] = [];
	let seq = 0;
	function close(id: string) {
		const current = active.get(id);
		active.delete(id);
		try {
			current?.close();
		} catch {
			console.warn("Could not dismiss notification");
		}
	}
	function clear() {
		for (const id of active.keys()) close(id);
	}
	function supported() {
		try {
			return Notification.isSupported();
		} catch {
			return false;
		}
	}
	function show(value: unknown) {
		const { id, target, ...options } = notificationInput(value);
		if (!supported()) return false;
		close(id);
		try {
			const notice = new Notification(options);
			const oldest = active.keys().next().value;
			if (active.size >= LIMIT && oldest) close(oldest);
			active.set(id, notice);
			function release() {
				return active.get(id) === notice && active.delete(id);
			}
			notice.on("close", release);
			let failed = false;
			notice.on("failed", () => {
				if (!release()) return;
				failed = true;
				console.warn("Notification delivery failed");
			});
			notice.on("click", () => {
				if (!release()) return;
				pending.push({ id, target, seq: ++seq });
				if (pending.length > LIMIT) pending.shift();
				try {
					focusWindow();
					const win = getWindow();
					if (win && !win.isDestroyed() && !win.webContents.isCrashed())
						win.webContents.send("argon:notifications:wake");
				} catch {
					console.warn("Could not wake notification listener");
				}
			});
			notice.show();
			return !failed;
		} catch {
			close(id);
			return false;
		}
	}
	ipcMain.handle("argon:notifications:supported", (event) => {
		checkSender(event);
		return supported();
	});
	ipcMain.handle("argon:notifications:show", (event, value: unknown) => {
		checkSender(event);
		return show(value);
	});
	ipcMain.handle("argon:notifications:close", (event, value: unknown) => {
		checkSender(event);
		close(notificationId(value));
	});
	// Retain the head until preload dispatches it: navigation may drop an IPC reply.
	ipcMain.handle("argon:notifications:next", (event, ack: unknown) => {
		checkSender(event);
		if (ack !== undefined) {
			if (!Number.isSafeInteger(ack)) throw new TypeError("Invalid notification acknowledgement");
			if (pending[0]?.seq === ack) pending.shift();
		}
		return pending[0];
	});
	return {
		clear,
		dispose() {
			clear();
			pending.length = 0;
		},
	};
}
