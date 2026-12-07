import type { GlobalEvent, SessionEventEnvelope } from "@argon/shared";
import { afterEach, expect, it, vi } from "vitest";
import { coalescer, watchFileTree } from "./file-tree-refresh";

afterEach(() => vi.useRealTimers());

it("refreshes on connect and same-cwd activity, coalesces bursts, and stops on disconnect", () => {
	vi.useFakeTimers();
	let listener!: (e: SessionEventEnvelope) => void;
	const unsubscribe = vi.fn();
	const visibility = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
	const refresh = vi.fn();
	const stop = watchFileTree(
		{
			onSessionEvent: (fn) => {
				listener = fn;
				return unsubscribe;
			},
		},
		"/project",
		(id) => (id === "same" ? "/project" : "/other"),
		refresh,
		visibility,
	);
	vi.advanceTimersByTime(200);
	expect(refresh).toHaveBeenCalledTimes(1);
	const event = (sessionId: string): SessionEventEnvelope => ({
		sessionId,
		seq: 1,
		event: { type: "run_settled", aborted: false },
	});
	listener(event("other"));
	vi.advanceTimersByTime(200);
	expect(refresh).toHaveBeenCalledTimes(1);
	listener(event("same"));
	listener(event("same"));
	vi.advanceTimersByTime(200);
	expect(refresh).toHaveBeenCalledTimes(2);
	listener(event("same"));
	stop();
	vi.advanceTimersByTime(30_000);
	visibility.dispatchEvent(new Event("visibilitychange"));
	vi.advanceTimersByTime(200);
	expect(refresh).toHaveBeenCalledTimes(2);
	expect(unsubscribe).toHaveBeenCalledOnce();
});

it("polls external changes only while visible and refreshes on returning to the page", () => {
	vi.useFakeTimers();
	const visibility = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
	const refresh = vi.fn();
	const stop = watchFileTree({ onSessionEvent: () => () => {} }, "/project", () => undefined, refresh, visibility);
	vi.advanceTimersByTime(10_200);
	expect(refresh).toHaveBeenCalledTimes(2);
	visibility.visibilityState = "hidden";
	vi.advanceTimersByTime(30_000);
	expect(refresh).toHaveBeenCalledTimes(2);
	visibility.visibilityState = "visible";
	visibility.dispatchEvent(new Event("visibilitychange"));
	vi.advanceTimersByTime(200);
	expect(refresh).toHaveBeenCalledTimes(3);
	stop();
});

it("refreshes when another client changes a directory within the project", () => {
	vi.useFakeTimers();
	let listener!: (event: GlobalEvent) => void;
	const unsubscribe = vi.fn();
	const refresh = vi.fn();
	const visibility = Object.assign(new EventTarget(), { visibilityState: "visible" as DocumentVisibilityState });
	const stop = watchFileTree(
		{
			onSessionEvent: () => () => {},
			onGlobalEvent: (callback) => {
				listener = callback;
				return unsubscribe;
			},
		},
		"/project",
		() => undefined,
		refresh,
		visibility,
	);
	vi.advanceTimersByTime(200);
	listener({ type: "fs_changed", directories: ["/project-other"] });
	vi.advanceTimersByTime(200);
	expect(refresh).toHaveBeenCalledTimes(1);
	listener({ type: "fs_changed", directories: ["/project/subfolder"] });
	vi.advanceTimersByTime(200);
	expect(refresh).toHaveBeenCalledTimes(2);
	stop();
	expect(unsubscribe).toHaveBeenCalledOnce();
});

it("coalesces calls during a run into one rerun and ignores runs from before a reset", async () => {
	const resolvers: (() => void)[] = [];
	const task = vi.fn((_key: string) => new Promise<void>((resolve) => resolvers.push(resolve)));
	const { run, reset } = coalescer(task);
	run("a");
	run("a");
	run("a");
	run("b");
	expect(task).toHaveBeenCalledTimes(2);
	resolvers.shift()!();
	await vi.waitFor(() => expect(task).toHaveBeenCalledTimes(3));
	expect(task.mock.calls.map((c) => c[0])).toEqual(["a", "b", "a"]);
	reset();
	run("b");
	expect(task).toHaveBeenCalledTimes(4);
	for (const resolve of resolvers.splice(0)) resolve();
	await Promise.resolve();
	await new Promise((r) => setTimeout(r, 0));
	expect(task).toHaveBeenCalledTimes(4);
});
