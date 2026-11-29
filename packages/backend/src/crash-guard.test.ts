import { EventEmitter } from "node:events";
import type { GlobalEvent } from "@argon/shared";
import { describe, expect, it, vi } from "vitest";
import { installCrashGuard } from "./crash-guard.ts";

function setup(overrides: { maxUncaught?: number; close?: () => Promise<void> } = {}) {
	const target = new EventEmitter();
	const events: GlobalEvent[] = [];
	let time = 0;
	const exit = vi.fn();
	const close = vi.fn(overrides.close ?? (async () => {}));
	const remove = installCrashGuard({
		broadcast: (event) => events.push(event),
		close,
		exit,
		now: () => time,
		maxUncaught: overrides.maxUncaught ?? 3,
		windowMs: 1000,
		reportIntervalMs: 500,
		closeTimeoutMs: 50,
		target: target as unknown as NodeJS.Process,
	});
	return { target, events, exit, close, remove, advance: (ms: number) => (time += ms) };
}

describe("installCrashGuard", () => {
	it("keeps running and reports uncaught exceptions and rejections", () => {
		const { target, events, exit } = setup();
		target.emit("uncaughtException", new Error("boom"));
		target.emit("unhandledRejection", "nope");
		expect(events).toEqual([
			{ type: "backend_error", message: "boom", fatal: false },
			{ type: "backend_error", message: "nope", fatal: false },
		]);
		expect(exit).not.toHaveBeenCalled();
	});

	it("throttles repeats of the same message", () => {
		const { target, events, advance } = setup({ maxUncaught: 100 });
		target.emit("unhandledRejection", new Error("same"));
		target.emit("unhandledRejection", new Error("same"));
		advance(600);
		target.emit("unhandledRejection", new Error("same"));
		expect(events).toHaveLength(2);
	});

	it("closes and exits after a burst of uncaught exceptions", async () => {
		const { target, events, exit, close } = setup();
		for (let i = 0; i < 3; i++) target.emit("uncaughtException", new Error("boom"));
		expect(events.at(-1)).toEqual({ type: "backend_error", message: "boom", fatal: true });
		await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
		expect(close).toHaveBeenCalledOnce();
		// Further exceptions while exiting do not close twice.
		target.emit("uncaughtException", new Error("boom"));
		expect(close).toHaveBeenCalledOnce();
	});

	it("does not count exceptions outside the window, and rejections never exit", () => {
		const { target, exit, advance } = setup();
		target.emit("uncaughtException", new Error("a"));
		target.emit("uncaughtException", new Error("b"));
		advance(1500);
		target.emit("uncaughtException", new Error("c"));
		for (let i = 0; i < 10; i++) target.emit("unhandledRejection", new Error(`r${i}`));
		expect(exit).not.toHaveBeenCalled();
	});

	it("exits even when closing hangs", async () => {
		const { target, exit } = setup({ close: () => new Promise(() => {}) });
		for (let i = 0; i < 3; i++) target.emit("uncaughtException", new Error("boom"));
		await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
	});

	it("removes its handlers", () => {
		const { target, remove } = setup();
		remove();
		expect(target.listenerCount("uncaughtException")).toBe(0);
		expect(target.listenerCount("unhandledRejection")).toBe(0);
	});
});
