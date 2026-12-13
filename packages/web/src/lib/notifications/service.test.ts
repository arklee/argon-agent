import type { AgentClient, ConnectionState, DesktopNotificationTarget, Notice, SessionSummary } from "@argon/shared";
import { afterEach, expect, it, vi } from "vitest";
import { availability, platform } from "./platform";
import { parsePreferences, useNotificationPreferences as prefs } from "./preferences";
import { notificationService } from "./service";

const target = { sessionId: "a", sessionPath: "opaque" };
const summary = { ...target, name: "Sample", firstMessage: "private" } as SessionSummary;
const result = { ...target, kind: "work_ended", workId: "1", result: "completed" } as const;
const ask = { ...target, kind: "input_requested", interactionId: "first", inputKind: "ask" } as const;
const ext = {
	kind: "extension",
	scope: "global",
	namespace: "me.build",
	id: "job",
	op: "show",
	content: { title: "secret", body: "detail" },
} as const;
let service: ReturnType<typeof notificationService> | undefined;
function setup(capabilities = ["system.notifications"]) {
	const win = new EventTarget();
	const doc = Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: vi.fn(() => false) });
	vi.stubGlobal("window", win);
	vi.stubGlobal("document", doc);
	prefs.setState(parsePreferences(null, true));
	const connection = {
		status: "connected",
		environment: { id: "local" },
		instanceId: "backend",
		capabilities,
	} as Extract<ConnectionState, { status: "connected" }>;
	const request = vi.fn(async () => ({ sessions: [summary] }));
	const host = { activeSessionId: "a", sessions: [summary], openSession: vi.fn(async () => {}) };
	const unavailable = vi.fn();
	const show = vi.spyOn(platform, "show").mockResolvedValue(true);
	const close = vi.spyOn(platform, "close").mockResolvedValue(undefined);
	const listen = vi.spyOn(platform, "onClick");
	service = notificationService({ request } as unknown as AgentClient, connection, () => host, unavailable);
	const send = (notice: Notice, eventId: string = crypto.randomUUID()) =>
		service?.receive({ type: "system_notification", notice, eventId });
	const click = (t?: DesktopNotificationTarget) => listen.mock.calls[0]![0]("uuid", t);
	return { send, show, close, win, doc, host, click, unavailable, request };
}
afterEach(() => {
	service?.dispose();
	service = undefined;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});
it("validates storage and ignores automatic events from old backends", () => {
	expect(parsePreferences("broken", false).enabled).toBe(false);
	expect(parsePreferences('{"enabled":1,"input":false,"preview":"bad"}', true)).toMatchObject({
		enabled: true,
		input: false,
		preview: "name",
	});
	const { show, send } = setup([]);
	send(ask);
	expect(show).not.toHaveBeenCalled();
});
it("suppresses foreground, checks both focus and visibility, and dismisses only viewed sessions", () => {
	const { doc, host, send, show, close, win } = setup();
	doc.hasFocus.mockReturnValue(true);
	host.activeSessionId = "b";
	send(result);
	expect(show).not.toHaveBeenCalled();
	prefs.setState({ timing: "unviewed" });
	send(ask);
	expect(show).toHaveBeenCalledOnce();
	doc.visibilityState = "hidden";
	host.activeSessionId = "a";
	service?.viewed();
	send(result);
	expect(close).not.toHaveBeenCalled();
	doc.visibilityState = "visible";
	doc.hasFocus.mockReturnValue(false);
	doc.dispatchEvent(new Event("visibilitychange"));
	expect(close).not.toHaveBeenCalled();
	doc.hasFocus.mockReturnValue(true);
	win.dispatchEvent(new Event("focus"));
	expect(close).toHaveBeenCalledTimes(2);
	send(ext);
	send(ask);
	expect(show).toHaveBeenCalledTimes(2);
	prefs.setState({ timing: "always" });
	send(ask);
	expect(show).toHaveBeenCalledTimes(3);
});
it("deduplicates broadcasts, handles concurrent requests and late delivery without reopening resolved slots", async () => {
	const { show, send, close } = setup();
	let resolve!: (value: boolean) => void;
	const pending = new Promise<boolean>((done) => {
		resolve = done;
	});
	show.mockReturnValueOnce(pending);
	send(ask, "same");
	send(ask, "same");
	send({ ...ask, interactionId: "other" });
	expect(show).toHaveBeenCalledTimes(2);
	const first = show.mock.calls[0]![0].id;
	const other = show.mock.calls[1]![0].id;
	send({ ...target, kind: "input_resolved", interactionId: "first" });
	expect(close).toHaveBeenCalledWith(first);
	resolve(true);
	await pending;
	expect(close).not.toHaveBeenCalledWith(other);
	prefs.setState({ input: false });
	expect(close).toHaveBeenCalledWith(other);
	send(ask);
	expect(show).toHaveBeenCalledTimes(2);
});
it("uses one result slot per session and cleans it on stop and disconnect", () => {
	const { send, show, close } = setup();
	send(result);
	send({ ...target, kind: "work_started", workId: "2" });
	send({ ...result, workId: "2", result: "error" });
	expect(close).toHaveBeenCalledWith(show.mock.calls[0]![0].id);
	expect(show.mock.calls[0]![1]).toEqual(show.mock.calls[1]![1]);
	send({ ...result, result: "stopped" });
	expect(show).toHaveBeenCalledTimes(2);
	expect(close).toHaveBeenCalledTimes(2);
	send(ask);
	service?.dispose();
	send(ask);
	expect(close).toHaveBeenCalledTimes(3);
	expect(show).toHaveBeenCalledTimes(3);
});
it("validates extension requests, isolates scopes and never falls back to first message", () => {
	const { send, show, close, host } = setup();
	host.sessions = [{ ...summary, name: undefined }];
	send({ ...ext, content: { title: "" } });
	send({ ...ext, namespace: " " });
	expect(show).not.toHaveBeenCalled();
	send(ext);
	send({ ...ext, ...target, scope: "session" });
	send({ ...ext, op: "close" });
	expect(close).toHaveBeenCalledOnce();
	expect(JSON.stringify(show.mock.calls)).not.toMatch(/secret|detail|private/);
	prefs.setState({ preview: "full", sound: false });
	send(ext);
	expect(show.mock.lastCall![0]).toMatchObject({ title: "secret", body: "detail", silent: true });
	prefs.setState({ preview: "hidden" });
	expect(close).toHaveBeenCalledTimes(3);
	send(ext);
	expect(show.mock.lastCall![0]).not.toHaveProperty("body");
	prefs.setState({ enabled: false });
	expect(close).toHaveBeenCalledTimes(4);
});
it("revalidates restored clicks without sending stale paths or navigating after disconnect", async () => {
	const { host, click, unavailable, request } = setup();
	const dest = { ...target, environmentId: "local", instanceId: "backend" };
	click({ ...dest, environmentId: "remote" });
	click({ ...dest, instanceId: "old" });
	click();
	expect(request).not.toHaveBeenCalled();
	click({ ...dest, sessionId: "gone", sessionPath: "old" });
	await Promise.resolve();
	expect(unavailable).toHaveBeenCalledTimes(3);
	click({ ...dest, sessionId: "reloaded" });
	await Promise.resolve();
	expect(host.openSession).toHaveBeenCalledWith(summary);
	click(dest);
	service?.dispose();
	await Promise.resolve();
	expect(host.openSession).toHaveBeenCalledOnce();
});
it("only requests permission on user action and never falls back from desktop", async () => {
	const requestPermission = vi.fn(async () => "denied");
	const close = vi.fn();
	class BrowserNotification {
		static permission = "default";
		static requestPermission = requestPermission;
		close = close;
	}
	const win = { Notification: BrowserNotification, isSecureContext: true, argonDesktop: undefined as unknown };
	vi.stubGlobal("window", win);
	vi.stubGlobal("Notification", BrowserNotification);
	const input = { id: "1", title: "sample", silent: true };
	expect(await availability()).toBe("default");
	expect(await platform.show(input, "test")).toBe(false);
	expect(requestPermission).not.toHaveBeenCalled();
	expect(await availability(true)).toBe("denied");
	BrowserNotification.permission = "granted";
	expect(await platform.show(input, "test")).toBe(true);
	await platform.close("1");
	expect(close).toHaveBeenCalledOnce();
	win.argonDesktop = {};
	expect(await availability()).toBe("upgrade");
	win.argonDesktop = { notifications: { show: vi.fn().mockRejectedValue(new Error()) } };
	expect(await platform.show(input, "test")).toBe(false);
});
