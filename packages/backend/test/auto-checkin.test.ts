import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderCheckinResult } from "@argon/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AutoCheckin, computeNextAt, FAILED_RETRY_MS } from "../src/auto-checkin.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "argon-auto-checkin-"));
	tempDirs.push(dir);
	return dir;
}

function makeResult(overrides: Partial<ProviderCheckinResult> = {}): ProviderCheckinResult {
	return {
		outcome: "claimed",
		credit: 10,
		streak: 1,
		message: "",
		until: "",
		...overrides,
	};
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("computeNextAt", () => {
	it("uses result.until plus 1-5 minute jitter when valid and in the future", () => {
		const nowMs = Date.parse("2026-12-03T10:00:00.000Z");
		const until = "2026-12-04T00:00:00.000Z";
		const next = computeNextAt(makeResult({ outcome: "claimed", until }), nowMs, () => 0.5);
		expect(next).toBe("2026-12-04T00:03:00.000Z");
	});

	it("falls back to next local midnight plus jitter when until is missing or past", () => {
		const now = new Date(2026, 11, 3, 14, 0, 0, 0);
		const expectedMidnight = new Date(2026, 11, 4, 0, 0, 0, 0).getTime() + 60_000;
		const next = computeNextAt(makeResult({ outcome: "done", until: "" }), now.getTime(), () => 0);
		expect(Date.parse(next)).toBe(expectedMidnight);
	});

	it("schedules 1 hour retry on failed outcome", () => {
		const nowMs = Date.parse("2026-12-03T10:00:00.000Z");
		const next = computeNextAt(makeResult({ outcome: "failed" }), nowMs, () => 0.5);
		expect(Date.parse(next)).toBe(nowMs + FAILED_RETRY_MS);
	});

	it("waits until next day for captcha, ineligible, and inactive outcomes", () => {
		const nowMs = Date.parse("2026-12-03T10:00:00.000Z");
		const until = "2026-12-04T00:00:00.000Z";
		for (const outcome of ["captcha", "ineligible", "inactive"] as const) {
			const next = computeNextAt(makeResult({ outcome, until }), nowMs, () => 0);
			expect(next).toBe("2026-12-04T00:01:00.000Z");
		}
	});
});

describe("AutoCheckin", () => {
	it("skips runDue when disabled", async () => {
		const dir = makeTempDir();
		const checkinProvider = vi.fn(async () => makeResult());
		const service = new AutoCheckin({
			argonHome: dir,
			isEnabled: () => false,
			listEligibleProviders: () => ["p1"],
			checkinProvider,
			onChanged: vi.fn(),
			betweenProvidersMs: 0,
		});
		await service.runDue();
		expect(checkinProvider).not.toHaveBeenCalled();
	});

	it("persists state across instances and avoids duplicate check-ins before nextAt", async () => {
		const dir = makeTempDir();
		let nowMs = Date.parse("2026-12-03T10:00:00.000Z");
		const onChanged = vi.fn();
		const checkinProvider = vi.fn(async () => makeResult({ until: "2026-12-04T00:00:00.000Z", credit: 50 }));

		const first = new AutoCheckin({
			argonHome: dir,
			isEnabled: () => true,
			listEligibleProviders: () => ["p1"],
			checkinProvider,
			onChanged,
			now: () => nowMs,
			random: () => 0,
			betweenProvidersMs: 0,
		});
		await first.runDue();
		expect(checkinProvider).toHaveBeenCalledTimes(1);
		expect(onChanged).toHaveBeenCalledTimes(1);
		expect(first.recordFor("p1")).toMatchObject({ source: "auto", result: { outcome: "claimed", credit: 50 } });

		const saved = JSON.parse(readFileSync(join(dir, "checkin-state.json"), "utf8"));
		expect(saved.p1.nextAt).toBe("2026-12-04T00:01:00.000Z");

		const second = new AutoCheckin({
			argonHome: dir,
			isEnabled: () => true,
			listEligibleProviders: () => ["p1"],
			checkinProvider,
			onChanged,
			now: () => nowMs,
			random: () => 0,
			betweenProvidersMs: 0,
		});
		await second.runDue();
		expect(checkinProvider).toHaveBeenCalledTimes(1);

		nowMs = Date.parse("2026-12-04T00:01:00.000Z");
		await second.runDue();
		expect(checkinProvider).toHaveBeenCalledTimes(2);
	});

	it("rethrows errors for manual check-in and records 1h retry for auto check-in", async () => {
		const dir = makeTempDir();
		let nowMs = Date.parse("2026-12-03T10:00:00.000Z");
		const checkinProvider = vi.fn(async () => {
			throw new Error("network down");
		});
		const service = new AutoCheckin({
			argonHome: dir,
			isEnabled: () => true,
			listEligibleProviders: () => ["p1"],
			checkinProvider,
			onChanged: vi.fn(),
			now: () => nowMs,
			betweenProvidersMs: 0,
		});

		await expect(service.checkin("p1", "manual")).rejects.toThrow("network down");
		expect(service.recordFor("p1")).toBeUndefined();

		await service.runDue();
		expect(service.recordFor("p1")).toMatchObject({
			source: "auto",
			result: { outcome: "failed", message: "network down" },
		});

		nowMs += FAILED_RETRY_MS - 1000;
		await service.runDue();
		expect(checkinProvider).toHaveBeenCalledTimes(2);

		nowMs += 1000;
		await service.runDue();
		expect(checkinProvider).toHaveBeenCalledTimes(3);
	});

	it("deduplicates concurrent manual and auto check-ins for the same provider", async () => {
		const dir = makeTempDir();
		let resolveCheckin!: (result: ProviderCheckinResult) => void;
		const checkinProvider = vi.fn(
			() =>
				new Promise<ProviderCheckinResult>((resolve) => {
					resolveCheckin = resolve;
				}),
		);
		const service = new AutoCheckin({
			argonHome: dir,
			isEnabled: () => true,
			listEligibleProviders: () => ["p1"],
			checkinProvider,
			onChanged: vi.fn(),
			betweenProvidersMs: 0,
		});

		const autoPromise = service.runDue();
		const manualPromise = service.checkin("p1", "manual");
		expect(checkinProvider).toHaveBeenCalledTimes(1);

		resolveCheckin(makeResult({ credit: 25 }));
		const [manualResult] = await Promise.all([manualPromise, autoPromise]);
		expect(manualResult.credit).toBe(25);
	});

	it("clears persisted state on clear()", async () => {
		const dir = makeTempDir();
		const onChanged = vi.fn();
		const service = new AutoCheckin({
			argonHome: dir,
			isEnabled: () => true,
			listEligibleProviders: () => ["p1"],
			checkinProvider: async () => makeResult(),
			onChanged,
			betweenProvidersMs: 0,
		});
		await service.checkin("p1", "manual");
		expect(service.recordFor("p1")).toBeDefined();

		service.clear("p1");
		expect(service.recordFor("p1")).toBeUndefined();
		expect(onChanged).toHaveBeenCalledTimes(2);
	});
});
