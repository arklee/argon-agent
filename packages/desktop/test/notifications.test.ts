import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
import { notificationBridge } from "../src/notification-bridge.ts";
import { registerNotifications } from "../src/notifications.ts";

const { handle, supported, create } = vi.hoisted(() => ({ handle: vi.fn(), supported: vi.fn(), create: vi.fn() }));
vi.mock("electron", () => ({
	ipcMain: { handle },
	Notification: Object.assign(
		function Notification(options: unknown) {
			return create(options);
		},
		{ isSupported: supported },
	),
}));
const id = randomUUID();
const target = { environmentId: "env", instanceId: "instance", sessionId: "session", sessionPath: "/private/path" };
const input = { id, title: "Task", silent: true, target };
const native = () => Object.assign(new EventEmitter(), { show: vi.fn(), close: vi.fn() });
const notices: ReturnType<typeof native>[] = [];
beforeEach(() => {
	vi.clearAllMocks();
	notices.length = 0;
	supported.mockReturnValue(true);
	create.mockImplementation(() => {
		const n = native();
		notices.push(n);
		return n;
	});
});
function setup() {
	const focus = vi.fn();
	const frame = {};
	const ipc = Object.assign(new EventEmitter(), {
		invoke: vi.fn(async (channel: string, arg: unknown) =>
			handle.mock.calls.find(([key]) => key === channel)?.[1]({ senderFrame: frame }, arg),
		),
	});
	const win = {
		isDestroyed: () => false,
		webContents: { isCrashed: () => false, send: (key: string) => ipc.emit(key) },
	};
	const manager = registerNotifications(
		(event) => {
			if (event.senderFrame !== frame) throw Error("Unauthorized");
		},
		focus,
		() => win as unknown as Electron.BrowserWindow,
	);
	const connect = () => notificationBridge(ipc as unknown as Electron.IpcRenderer);
	return { manager, focus, ipc, connect, bridge: connect() };
}
it("checks every sender and validates both sides before using native APIs", async () => {
	const { bridge, ipc } = setup();
	for (const [, handler] of handle.mock.calls)
		expect(() => handler({ senderFrame: {} }, input)).toThrow("Unauthorized");
	for (const patch of [
		{ id: "path" },
		{ title: "x".repeat(121) },
		{ body: "x".repeat(501) },
		{ silent: 1 },
		{ icon: "url" },
		{ target: { ...target, url: "url" } },
		{ target: { sessionId: 1 } },
	]) {
		const bad = { ...input, ...patch };
		await expect(bridge.show(bad as typeof input)).rejects.toThrow();
		expect(ipc.invoke).not.toHaveBeenCalled();
		await expect(ipc.invoke("argon:notifications:show", bad)).rejects.toThrow();
		ipc.invoke.mockClear();
	}
	expect(create).not.toHaveBeenCalled();
});
it("restores a live window once and ignores stale native callbacks", async () => {
	const { bridge, focus } = setup();
	const click = vi.fn();
	bridge.onClick(click);
	await bridge.show(input);
	await bridge.show(input);
	expect(create).toHaveBeenCalledWith({ title: "Task", silent: true });
	expect(notices[0]?.close).toHaveBeenCalledOnce();
	for (const event of ["close", "failed", "click"]) notices[0]?.emit(event);
	expect(focus).not.toHaveBeenCalled();
	notices[1]?.emit("click");
	notices[1]?.emit("click");
	await vi.waitFor(() => expect(click).toHaveBeenCalledWith(id, target));
	expect(click).toHaveBeenCalledOnce();
	expect(focus).toHaveBeenCalledOnce();
});
it("keeps the clicked target through reload but clears other notices", async () => {
	const { bridge, connect, manager, focus } = setup();
	await bridge.show(input);
	await bridge.show({ ...input, id: randomUUID() });
	focus.mockImplementation(manager.clear);
	notices[0]?.emit("click");
	expect(notices[1]?.close).toHaveBeenCalledOnce();
	notices[1]?.emit("click");
	const click = vi.fn();
	const unsubscribe = connect().onClick(click);
	await vi.waitFor(() => expect(click).toHaveBeenCalledWith(id, target));
	unsubscribe();
	connect().onClick(click);
	await new Promise((resolve) => setImmediate(resolve));
	expect(click).toHaveBeenCalledOnce();
});
it("handles unsupported, failed and cancelled notifications", async () => {
	const { bridge, focus } = setup();
	supported.mockReturnValueOnce(false);
	expect(await bridge.show(input)).toBe(false);
	create.mockImplementationOnce(() => {
		throw Error();
	});
	expect(await bridge.show(input)).toBe(false);
	await bridge.show(input);
	notices[0]?.emit("failed");
	notices[0]?.emit("click");
	await bridge.show(input);
	await bridge.close(id);
	await bridge.close(id);
	notices[1]?.emit("click");
	expect(notices[1]?.close).toHaveBeenCalledOnce();
	expect(focus).not.toHaveBeenCalled();
});
