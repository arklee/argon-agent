import type { AccountPool, ProviderAccountUsage } from "@argon/shared";
import { describe, expect, it, vi } from "vitest";
import { AccountPoolPicker, fallbackRemaining, type Remaining } from "./account-pool.ts";

const empty: Remaining = { fraction: null, balance: null, unit: "", onCredits: false, exhausted: false };
function setup() {
	let now = 1000;
	const config: AccountPool = { enabled: true, strategy: "quota", exclude: [] };
	const readings = new Map<string, Remaining>();
	const usage = vi.fn(
		async (id: string) => ({ ...readings.get(id), windows: [], error: "" }) as unknown as ProviderAccountUsage,
	);
	const deps = {
		pool: () => config,
		candidates: () => ["base", "base@a", "base@b"],
		configured: (_id: string) => true,
		hasModel: (_provider: string, _id: string) => true,
		isPlugin: () => true,
		usage,
		remaining: (value: ProviderAccountUsage) => value as unknown as Remaining,
	};
	const picker = new AccountPoolPicker(deps, () => now);
	return {
		config,
		deps,
		usage,
		readings,
		picker,
		advance: () => {
			now += 60_000;
		},
	};
}

describe("account pool", () => {
	it("rotates synchronously on unknown quota; deduplicates background reads", async () => {
		const s = setup();
		expect(s.picker.pick("base", "m").model.provider).toBe("base");
		expect(s.picker.pick("base", "m").model.provider).toBe("base@a");
		expect(s.picker.pick("base", "m").model.provider).toBe("base@b");
		await s.picker.usage("base");
		expect(s.usage).toHaveBeenCalledTimes(3);
	});
	it("filters excluded, unsigned, and missing models; single candidate has no pool", () => {
		const s = setup();
		s.config.exclude = ["base"];
		s.deps.configured = (id) => id !== "base@a";
		expect(s.picker.pick("base", "m")).toEqual({ model: { provider: "base@b", id: "m" } });
		s.deps.hasModel = () => false;
		expect(s.picker.pick("base", "m")).toEqual({ model: { provider: "base", id: "m" } });
	});
	it("disabled pools and native providers do not fetch quota", () => {
		const s = setup();
		s.deps.isPlugin = () => false;
		expect(s.picker.pick("base", "m").pool).toBe("base");
		expect(s.picker.pick("base", "m").model.provider).toBe("base@a");
		s.config.enabled = false;
		expect(s.picker.pick("base", "m").pool).toBeUndefined();
		expect(s.usage).not.toHaveBeenCalled();
	});
	it("quota ranks shares, puts credits last and drops exhausted", async () => {
		const s = setup();
		s.readings.set("base", { ...empty, fraction: 0.9, onCredits: true });
		s.readings.set("base@a", { ...empty, fraction: 0.1 });
		s.readings.set("base@b", { ...empty, fraction: 1, exhausted: true });
		await Promise.all(s.deps.candidates().map((id) => s.picker.usage(id)));
		expect(s.picker.pick("base", "m").model.provider).toBe("base@a");
		s.readings.set("base", { ...empty, exhausted: true });
		s.readings.set("base@a", { ...empty, exhausted: true });
		await Promise.all(s.deps.candidates().map((id) => s.picker.usage(id)));
		expect(s.picker.pick("base", "m")).toEqual({ model: { provider: "base", id: "m" } });
	});
	it("compares wallets only with the same unit; unknown breaks ties by recency", async () => {
		const s = setup();
		s.readings.set("base", { ...empty, balance: 2, unit: "USD" });
		s.readings.set("base@a", { ...empty, balance: 10, unit: "USD" });
		s.readings.set("base@b", { ...empty, balance: 1000, unit: "points" });
		await Promise.all(s.deps.candidates().map((id) => s.picker.usage(id)));
		expect(s.picker.pick("base", "m").model.provider).toBe("base@a");
		for (const id of s.deps.candidates()) s.readings.set(id, empty);
		await Promise.all(s.deps.candidates().map((id) => s.picker.usage(id)));
		expect(s.picker.pick("base", "m").model.provider).toBe("base");
	});
	it("uses stale cache, refreshes at 60s and after settled invalidation", async () => {
		const s = setup();
		s.readings.set("base", { ...empty, fraction: 1 });
		s.readings.set("base@a", { ...empty, fraction: 0.5 });
		s.readings.set("base@b", { ...empty, fraction: 0.2 });
		await Promise.all(s.deps.candidates().map((id) => s.picker.usage(id)));
		s.usage.mockClear();
		s.picker.pick("base", "m");
		expect(s.usage).not.toHaveBeenCalled();
		s.advance();
		s.readings.set("base", { ...empty, exhausted: true });
		expect(s.picker.pick("base", "m").model.provider).toBe("base");
		await Promise.all(s.deps.candidates().map((id) => s.picker.usage(id)));
		expect(s.picker.pick("base", "m").model.provider).toBe("base@a");
		s.usage.mockClear();
		s.picker.stale("base@a");
		s.picker.pick("base", "m");
		await s.picker.usage("base@a");
		expect(s.usage).toHaveBeenCalledTimes(1);
		s.picker.pick("base", "m");
		await Promise.resolve();
		expect(s.usage).toHaveBeenCalledTimes(1);
	});
	it("falls back safely when quota reads reject", async () => {
		const s = setup();
		s.deps.remaining = fallbackRemaining;
		s.usage.mockRejectedValue(Error("offline"));
		await expect(s.picker.usage("base")).rejects.toThrow("offline");
		expect(s.picker.pick("base", "m").model.provider).toBe("base@a");
	});
	it("compatibility fallback only interprets non-aside fractions and auth errors", () => {
		const usage = {
			windows: [{ used: 100, aside: true }, { used: 50 }],
			error: "",
			signIn: "",
		} as ProviderAccountUsage;
		expect(fallbackRemaining(usage)).toEqual({ ...empty, fraction: 0.5 });
		expect(fallbackRemaining({ ...usage, signIn: "expired" }).exhausted).toBe(true);
		expect(fallbackRemaining({ ...usage, error: "failed" }).exhausted).toBe(true);
	});
});
