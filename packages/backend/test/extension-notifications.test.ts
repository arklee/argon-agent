import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createExtensionUiBridge } from "../src/extension-ui-bridge.ts";

const show = "argon:notifications:show";
const close = "argon:notifications:close";

function host(scope: "session" | "global", onNotification?: (notice: unknown) => void) {
	const bridge = createExtensionUiBridge({ scope, onNotification });
	const events = createEventBus();
	const factory = typeof bridge.extension === "function" ? bridge.extension : bridge.extension.factory;
	factory({ events, on: vi.fn() } as unknown as ExtensionAPI);
	return { bridge, events };
}

describe("extension notifications", () => {
	it.each(["session", "global"] as const)("delivers live without GUI or attach in %s", (scope) => {
		const notify = vi.fn();
		const { bridge, events } = host(scope, notify);
		const key = { namespace: scope, id: "result" };
		const content = { title: "构建完成", body: "通过", level: "success", silent: true };
		events.emit(show, { ...key, ...content });
		events.emit(close, key);
		expect(notify.mock.calls).toEqual([
			[{ kind: "extension", ...key, op: "show", content }],
			[{ kind: "extension", ...key, op: "close" }],
		]);
		for (let i = 0; i < 2; i++) events.emit(show, { namespace: scope, title: "One-off" });
		expect(notify.mock.calls[2]?.[0].id).toEqual(expect.any(String));
		expect(notify.mock.calls[2]?.[0].id).not.toBe(notify.mock.calls[3]?.[0].id);
		const replay = vi.fn();
		bridge.onEvent(replay);
		expect(replay).not.toHaveBeenCalled();
	});

	it("rejects malformed payloads and extra fields before forwarding", () => {
		const notify = vi.fn();
		const { events } = host("session", notify);
		const namespace = "test";
		for (const invalid of [
			{ namespace: " " },
			{ namespace: "x".repeat(129) },
			{ id: null },
			{ id: "x".repeat(129) },
			{ title: " " },
			{ title: "x".repeat(121) },
			{ body: "x".repeat(501) },
			{ body: "a\0b" },
			{ level: "urgent" },
			{ silent: 0 },
			{ url: "file:///" },
			{ scope: "global" },
			{ force: true },
		])
			events.emit(show, { namespace, title: "test", ...invalid });
		events.emit(close, { namespace });
		events.emit(close, { namespace, id: "a", sessionId: "other" });
		expect(notify).not.toHaveBeenCalled();
	});

	it("shares rolling quotas across both hosts but always forwards closes", () => {
		const clock = vi.spyOn(performance, "now").mockReturnValue(1e9);
		try {
			const notify = vi.fn();
			const session = host("session", notify).events;
			const global = host("global", notify).events;
			const request = { namespace: "build", title: "Ready" };
			for (let i = 0; i < 5; i++) session.emit(show, request);
			global.emit(show, request);
			expect(notify).toHaveBeenCalledTimes(5);
			for (let i = 0; i < 30; i++) global.emit(show, { namespace: String(i), title: "Ready" });
			expect(notify).toHaveBeenCalledTimes(30);
			session.emit(close, { namespace: "build", id: "a" });
			expect(notify).toHaveBeenCalledTimes(31);
			clock.mockReturnValue(1e9 + 60_000);
			global.emit(show, request);
			expect(notify).toHaveBeenCalledTimes(32);
		} finally {
			clock.mockRestore();
		}
	});
});
