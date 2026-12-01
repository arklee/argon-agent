/**
 * Process-wide safety net (docs/process-isolation.md "先做的低成本措施"). All sessions share this
 * process, so one stray exception from an extension timer or an un-awaited promise would otherwise end
 * every session at once. Errors are logged and reported to clients, and the backend keeps running;
 * only a burst of uncaught exceptions (the process is likely broken) closes it so that its supervisor
 * (desktop, systemd, the resident service) starts a fresh one.
 */
import type { GlobalEvent } from "@argon/shared";
import { createLogger } from "./log.ts";

const log = createLogger("crash-guard");

export interface CrashGuardOptions {
	/** Report to connected clients. */
	broadcast(event: GlobalEvent): void;
	/** Close the backend before exiting after a burst (bounded by `closeTimeoutMs`). */
	close(): Promise<void>;
	/** Uncaught exceptions within `windowMs` that make the process exit. */
	maxUncaught?: number;
	windowMs?: number;
	closeTimeoutMs?: number;
	/** Identical messages reported to clients at most once per this interval. */
	reportIntervalMs?: number;
	now?: () => number;
	exit?: (code: number) => void;
	target?: Pick<NodeJS.Process, "on" | "off">;
}

function describe(value: unknown): string {
	if (value instanceof Error) return value.message || value.name;
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value) ?? String(value);
	} catch {
		return String(value);
	}
}

/** Install the handlers; returns a function that removes them. */
export function installCrashGuard(options: CrashGuardOptions): () => void {
	const {
		maxUncaught = 5,
		windowMs = 60_000,
		closeTimeoutMs = 5_000,
		reportIntervalMs = 10_000,
		now = Date.now,
		exit = (code: number) => process.exit(code),
		target = process,
	} = options;
	const recent: number[] = [];
	const reported = new Map<string, number>();
	let exiting = false;
	let handling = false;

	const report = (message: string, fatal: boolean) => {
		const at = now();
		const last = reported.get(message);
		if (!fatal && last !== undefined && at - last < reportIntervalMs) return;
		reported.set(message, at);
		if (reported.size > 100) reported.delete(reported.keys().next().value as string);
		try {
			options.broadcast({ type: "backend_error", message, fatal });
		} catch {
			// A failing client send must not throw back into the handler.
		}
	};

	const shutdown = () => {
		if (exiting) return;
		exiting = true;
		log.error(`${maxUncaught} uncaught exceptions within ${windowMs / 1000}s; restarting the backend`);
		const timeout = new Promise<void>((resolve) => setTimeout(resolve, closeTimeoutMs).unref());
		void Promise.race([options.close().catch(() => {}), timeout]).finally(() => exit(1));
	};

	const onUncaught = (error: unknown) => {
		// A handler that itself throws (e.g. stderr gone) would recurse; drop the nested one.
		if (handling) return;
		handling = true;
		try {
			log.error("Uncaught exception (backend keeps running)", error);
			const at = now();
			recent.push(at);
			while (recent.length > 0 && at - (recent[0] ?? at) > windowMs) recent.shift();
			const fatal = recent.length >= maxUncaught;
			report(describe(error), fatal);
			if (fatal) shutdown();
		} catch {
			// Never let the safety net crash the process.
		} finally {
			handling = false;
		}
	};

	const onRejection = (reason: unknown) => {
		if (handling) return;
		handling = true;
		try {
			log.error("Unhandled promise rejection (backend keeps running)", reason);
			report(describe(reason), false);
		} catch {
			// as above
		} finally {
			handling = false;
		}
	};

	target.on("uncaughtException", onUncaught);
	target.on("unhandledRejection", onRejection);
	return () => {
		target.off("uncaughtException", onUncaught);
		target.off("unhandledRejection", onRejection);
	};
}
