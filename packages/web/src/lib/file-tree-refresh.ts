import type { AgentClient } from "@argon/shared";
import { backendPathSuffix } from "./backend-path";

/** Subscribe only while the file tree is mounted and connected. No backend filesystem watch needed. */
export function watchFileTree(
	client: Pick<AgentClient, "onSessionEvent"> & Partial<Pick<AgentClient, "onGlobalEvent" | "connection">>,
	cwd: string,
	sessionCwd: (id: string) => string | undefined,
	refresh: () => void,
	visibility: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener"> = document,
): () => void {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const schedule = () => {
		if (visibility.visibilityState !== "visible") return;
		timer ??= setTimeout(() => {
			timer = undefined;
			if (visibility.visibilityState === "visible") refresh();
		}, 200);
	};
	schedule(); // Mount and reconnect, including restored expanded directories.
	const unsubscribe = client.onSessionEvent(({ sessionId, event }) => {
		if (event.type !== "tool_ended" && event.type !== "run_settled") return;
		if (sessionCwd(sessionId) === cwd) schedule();
	});
	const unsubscribeGlobal = client.onGlobalEvent?.((event) => {
		if (event.type !== "fs_changed") return;
		const windows = client.connection?.status === "connected" && client.connection.environment.platform === "win32";
		if (
			event.directories.some(
				(path) =>
					backendPathSuffix(cwd, path, windows) !== undefined || backendPathSuffix(path, cwd, windows) !== undefined,
			)
		)
			schedule();
	});
	const poll = setInterval(schedule, 10_000);
	visibility.addEventListener("visibilitychange", schedule);
	return () => {
		unsubscribe();
		unsubscribeGlobal?.();
		clearInterval(poll);
		clearTimeout(timer);
		visibility.removeEventListener("visibilitychange", schedule);
	};
}

/**
 * Runs `task(key)` at most once at a time per key. Calls made while it runs collapse into one more run
 * afterwards, so a refresh that arrives mid-request is delayed, never lost. `reset` forgets runs in flight
 * (their completion no longer triggers anything), for unmount or a cwd switch.
 */
export function coalescer<K>(task: (key: K) => Promise<unknown>) {
	const running = new Map<K, { again: boolean }>();
	const run = (key: K): void => {
		const current = running.get(key);
		if (current) {
			current.again = true;
			return;
		}
		const entry = { again: false };
		running.set(key, entry);
		void task(key)
			.catch(() => {})
			.finally(() => {
				if (running.get(key) !== entry) return;
				running.delete(key);
				if (entry.again) run(key);
			});
	};
	return { run, reset: () => running.clear() };
}
