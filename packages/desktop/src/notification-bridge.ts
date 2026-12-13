import type { DesktopNotificationInput, DesktopNotificationsBridge, DesktopNotificationTarget } from "@argon/shared";

export function notificationId(value: unknown): string {
	if (typeof value !== "string" || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value))
		throw new TypeError("Invalid notification ID");
	return value;
}
function fields(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((k) => !keys.includes(k)))
		throw new TypeError("Invalid notification");
}
function string(value: unknown, limit: number) {
	if (typeof value !== "string" || !value.trim() || value.length > limit || value.includes("\0"))
		throw new TypeError("Invalid notification field");
	return value;
}
function target(value: unknown): DesktopNotificationTarget | undefined {
	if (value === undefined) return;
	fields(value, ["environmentId", "instanceId", "sessionId", "sessionPath"]);
	const { environmentId, instanceId, sessionId, sessionPath } = value;
	return {
		environmentId: string(environmentId, 512),
		sessionId: string(sessionId, 512),
		...(instanceId === undefined ? {} : { instanceId: string(instanceId, 512) }),
		...(sessionPath === undefined ? {} : { sessionPath: string(sessionPath, 32768) }),
	};
}
function plainText(value: unknown, limit: number): value is string {
	return (
		typeof value === "string" &&
		value.length <= limit * 2 &&
		Array.from(value).length <= limit &&
		!/\p{Cc}/u.test(value.replace(/[\n\r\t]/g, ""))
	);
}
export function notificationInput(value: unknown): DesktopNotificationInput {
	fields(value, ["id", "title", "body", "silent", "target"]);
	const { id, title, body, silent } = value;
	if (
		!plainText(title, 120) ||
		!title.trim() ||
		(body !== undefined && !plainText(body, 500)) ||
		typeof silent !== "boolean"
	)
		throw new TypeError("Invalid notification");
	return {
		id: notificationId(id),
		title,
		...(body === undefined ? {} : { body }),
		silent,
		...(value.target === undefined ? {} : { target: target(value.target) }),
	};
}
export function notificationBridge(ipc: Electron.IpcRenderer): DesktopNotificationsBridge {
	const listeners = new Set<Parameters<DesktopNotificationsBridge["onClick"]>[0]>();
	// Wakeups are only hints. Pull again on subscription, including after a reload.
	let draining = false;
	let requested = false;
	async function drain() {
		requested = true;
		if (draining) return;
		draining = true;
		try {
			let ack: number | undefined;
			do {
				requested = false;
				const click = await ipc.invoke("argon:notifications:next", ack);
				ack = undefined;
				if (click && listeners.size) {
					const id = notificationId(click.id);
					const destination = target(click.target);
					if (!Number.isSafeInteger(click.seq)) return;
					for (const listener of [...listeners]) {
						try {
							listener(id, destination);
						} catch {
							console.warn("Notification listener failed");
						}
					}
					ack = click.seq;
				}
			} while (ack !== undefined || requested);
		} catch {
			console.warn("Could not retrieve notification click");
		} finally {
			draining = false;
		}
	}
	const wake = () => {
		void drain();
	};
	return {
		isSupported: () => ipc.invoke("argon:notifications:supported"),
		show: async (input) => ipc.invoke("argon:notifications:show", notificationInput(input)),
		close: async (id) => ipc.invoke("argon:notifications:close", notificationId(id)),
		onClick(listener) {
			if (typeof listener !== "function") throw new TypeError("Invalid notification listener");
			if (!listeners.size) ipc.on("argon:notifications:wake", wake);
			listeners.add(listener);
			wake();
			return () => {
				listeners.delete(listener);
				if (!listeners.size) ipc.removeListener("argon:notifications:wake", wake);
			};
		},
	};
}
