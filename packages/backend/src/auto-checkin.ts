import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ProviderCheckinRecord, ProviderCheckinResult } from "@argon/shared";
import { log } from "./log.ts";

export const DEFAULT_TICK_MS = 30 * 60 * 1000;
export const DEFAULT_STARTUP_DELAY_MS = 15_000;
export const DEFAULT_BETWEEN_PROVIDERS_MS = 2_000;
export const FAILED_RETRY_MS = 60 * 60 * 1000;

interface StoredCheckinEntry extends ProviderCheckinRecord {
	nextAt: string;
}

export interface AutoCheckinOptions {
	argonHome: string;
	isEnabled: () => boolean;
	listEligibleProviders: () => string[];
	checkinProvider: (providerId: string) => Promise<ProviderCheckinResult>;
	onChanged: () => void;
	now?: () => number;
	random?: () => number;
	tickMs?: number;
	startupDelayMs?: number;
	betweenProvidersMs?: number;
}

/** Compute the next scheduled check-in timestamp for a given outcome. */
export function computeNextAt(
	result: ProviderCheckinResult,
	nowMs: number,
	random: () => number = Math.random,
): string {
	if (result.outcome === "failed") {
		return new Date(nowMs + FAILED_RETRY_MS).toISOString();
	}
	const parsedUntil = result.until ? Date.parse(result.until) : Number.NaN;
	let base: number;
	if (Number.isFinite(parsedUntil) && parsedUntil > nowMs) {
		base = parsedUntil;
	} else {
		const nextMidnight = new Date(nowMs);
		nextMidnight.setHours(24, 0, 0, 0);
		base = nextMidnight.getTime();
	}
	const jitterMs = Math.floor((1 + random() * 4) * 60_000);
	return new Date(base + jitterMs).toISOString();
}

function isRecordEntry(value: unknown): value is StoredCheckinEntry {
	if (!value || typeof value !== "object") return false;
	const v = value as Partial<StoredCheckinEntry>;
	return (
		typeof v.at === "string" &&
		typeof v.nextAt === "string" &&
		(v.source === "auto" || v.source === "manual") &&
		typeof v.result === "object" &&
		v.result !== null &&
		typeof v.result.outcome === "string"
	);
}

/**
 * Backend-owned daily auto check-in scheduler for signed-in magpie plugin providers.
 * Uses a lightweight 30-minute tick against persisted `nextAt` timestamps.
 */
export class AutoCheckin {
	private readonly file: string;
	private readonly entries = new Map<string, StoredCheckinEntry>();
	private readonly inflight = new Map<string, Promise<ProviderCheckinResult>>();
	private readonly now: () => number;
	private readonly random: () => number;
	private readonly tickMs: number;
	private readonly startupDelayMs: number;
	private readonly betweenProvidersMs: number;

	private startupTimer?: ReturnType<typeof setTimeout>;
	private intervalTimer?: ReturnType<typeof setInterval>;
	private triggerTimer?: ReturnType<typeof setTimeout>;
	private scanning = false;
	private disposed = false;

	constructor(private readonly options: AutoCheckinOptions) {
		this.file = join(options.argonHome, "checkin-state.json");
		this.now = options.now ?? Date.now;
		this.random = options.random ?? Math.random;
		this.tickMs = options.tickMs ?? DEFAULT_TICK_MS;
		this.startupDelayMs = options.startupDelayMs ?? DEFAULT_STARTUP_DELAY_MS;
		this.betweenProvidersMs = options.betweenProvidersMs ?? DEFAULT_BETWEEN_PROVIDERS_MS;
		this.load();
	}

	private load(): void {
		try {
			const raw = JSON.parse(readFileSync(this.file, "utf8")) as unknown;
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
			for (const [providerId, entry] of Object.entries(raw as Record<string, unknown>)) {
				if (isRecordEntry(entry)) this.entries.set(providerId, entry);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				log.warn(`[auto-checkin] reading state failed: ${String(error)}`);
			}
		}
	}

	private persist(): void {
		const data: Record<string, StoredCheckinEntry> = {};
		for (const [providerId, entry] of this.entries) data[providerId] = entry;
		mkdirSync(dirname(this.file), { recursive: true });
		const tmp = `${this.file}.${randomUUID()}`;
		try {
			writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
			renameSync(tmp, this.file);
		} finally {
			rmSync(tmp, { force: true });
		}
	}

	start(): void {
		if (this.disposed) return;
		this.startupTimer = setTimeout(() => {
			this.startupTimer = undefined;
			void this.runDue();
		}, this.startupDelayMs);
		this.startupTimer.unref();

		this.intervalTimer = setInterval(() => {
			void this.runDue();
		}, this.tickMs);
		this.intervalTimer.unref();
	}

	dispose(): void {
		this.disposed = true;
		if (this.startupTimer) {
			clearTimeout(this.startupTimer);
			this.startupTimer = undefined;
		}
		if (this.intervalTimer) {
			clearInterval(this.intervalTimer);
			this.intervalTimer = undefined;
		}
		if (this.triggerTimer) {
			clearTimeout(this.triggerTimer);
			this.triggerTimer = undefined;
		}
	}

	triggerSoon(delayMs = 0): void {
		if (this.disposed || !this.options.isEnabled()) return;
		if (this.triggerTimer) {
			clearTimeout(this.triggerTimer);
			this.triggerTimer = undefined;
		}
		if (delayMs <= 0) {
			void this.runDue();
			return;
		}
		this.triggerTimer = setTimeout(() => {
			this.triggerTimer = undefined;
			void this.runDue();
		}, delayMs);
		this.triggerTimer.unref();
	}

	recordFor(providerId: string): ProviderCheckinRecord | undefined {
		const entry = this.entries.get(providerId);
		if (!entry) return undefined;
		return { at: entry.at, source: entry.source, result: entry.result };
	}

	clear(providerId: string): void {
		if (!this.entries.delete(providerId)) return;
		try {
			this.persist();
		} catch (error) {
			log.warn(`[auto-checkin] persisting cleared state failed: ${String(error)}`);
		}
		this.options.onChanged();
	}

	async checkin(providerId: string, source: "manual" | "auto" = "manual"): Promise<ProviderCheckinResult> {
		const existing = this.inflight.get(providerId);
		if (existing) return existing;

		const run = (async () => {
			try {
				const result = await this.options.checkinProvider(providerId);
				const nowMs = this.now();
				this.entries.set(providerId, {
					at: new Date(nowMs).toISOString(),
					nextAt: computeNextAt(result, nowMs, this.random),
					source,
					result,
				});
				try {
					this.persist();
				} catch (error) {
					log.warn(`[auto-checkin] persisting state failed: ${String(error)}`);
				}
				this.options.onChanged();
				return result;
			} catch (error) {
				if (source === "manual") throw error;
				const message = error instanceof Error ? error.message : String(error);
				log.warn(`[auto-checkin] ${providerId} failed: ${message}`);
				const nowMs = this.now();
				const result: ProviderCheckinResult = {
					outcome: "failed",
					credit: 0,
					streak: 0,
					message,
					until: "",
				};
				this.entries.set(providerId, {
					at: new Date(nowMs).toISOString(),
					nextAt: new Date(nowMs + FAILED_RETRY_MS).toISOString(),
					source,
					result,
				});
				try {
					this.persist();
				} catch (persistError) {
					log.warn(`[auto-checkin] persisting failed state failed: ${String(persistError)}`);
				}
				this.options.onChanged();
				return result;
			} finally {
				this.inflight.delete(providerId);
			}
		})();

		this.inflight.set(providerId, run);
		return run;
	}

	async runDue(): Promise<void> {
		if (this.scanning || this.disposed || !this.options.isEnabled()) return;
		this.scanning = true;
		try {
			const providers = this.options.listEligibleProviders();
			const due: string[] = [];
			const nowMs = this.now();
			for (const providerId of providers) {
				const entry = this.entries.get(providerId);
				const nextMs = entry ? Date.parse(entry.nextAt) : Number.NaN;
				if (!entry || !Number.isFinite(nextMs) || nextMs <= nowMs) {
					due.push(providerId);
				}
			}
			for (let i = 0; i < due.length; i++) {
				if (this.disposed || !this.options.isEnabled()) break;
				const providerId = due[i];
				if (!providerId) continue;
				await this.checkin(providerId, "auto");
				if (i < due.length - 1 && this.betweenProvidersMs > 0 && !this.disposed) {
					await new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, this.betweenProvidersMs);
						timer.unref();
					});
				}
			}
		} finally {
			this.scanning = false;
		}
	}
}
