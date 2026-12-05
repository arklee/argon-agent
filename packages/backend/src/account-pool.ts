import type { AccountPool, ModelRef, ProviderAccountUsage } from "@argon/shared";

export interface Remaining {
	fraction: number | null;
	balance: number | null;
	unit: string;
	onCredits: boolean;
	exhausted: boolean;
}

/** Compatibility with published magpie-pi versions that predate remaining(). */
export function fallbackRemaining(usage: ProviderAccountUsage): Remaining {
	const shares = usage.windows.filter((w) => !w.aside && typeof w.used === "number").map((w) => w.used as number);
	return {
		fraction: shares.length ? Math.max(0, Math.min(1, 1 - Math.max(...shares) / 100)) : null,
		balance: null,
		unit: "",
		onCredits: false,
		exhausted: !!usage.error || usage.signIn === "expired",
	};
}

type Dependencies = {
	pool(base: string): AccountPool | undefined;
	candidates(base: string): string[];
	configured(id: string): boolean;
	hasModel(provider: string, id: string): boolean;
	isPlugin(id: string): boolean;
	usage(id: string): Promise<ProviderAccountUsage>;
	remaining(usage: ProviderAccountUsage, modelId: string): Remaining;
};

/** One backend-wide picker. Selection is synchronous and never waits for usage IO. */
export class AccountPoolPicker {
	private readonly cache = new Map<string, { usage: ProviderAccountUsage; at: number }>();
	private readonly pending = new Map<string, Promise<ProviderAccountUsage>>();
	private readonly picked = new Map<string, number>();
	private sequence = 0;
	private readonly revisions = new Map<string, number>();
	constructor(
		private readonly deps: Dependencies,
		private readonly now = Date.now,
	) {}

	stale(provider: string) {
		this.revisions.set(provider, (this.revisions.get(provider) ?? 0) + 1);
		const entry = this.cache.get(provider);
		if (entry) entry.at = -Infinity;
	}

	/** Shared with providers.accountUsage so explicit reads also populate the pool cache. */
	usage(provider: string): Promise<ProviderAccountUsage> {
		const pending = this.pending.get(provider);
		if (pending) return pending;
		const revision = this.revisions.get(provider);
		const request = Promise.resolve()
			.then(() => this.deps.usage(provider))
			.then(
				(usage) => {
					// A turn may have settled while this read was in flight; keep that invalidation.
					this.cache.set(provider, { usage, at: revision !== this.revisions.get(provider) ? -Infinity : this.now() });
					return usage;
				},
				(error: unknown) => {
					const usage = { windows: [], error: String(error) } as unknown as ProviderAccountUsage;
					this.cache.set(provider, { usage, at: revision !== this.revisions.get(provider) ? -Infinity : this.now() });
					throw error;
				},
			)
			.finally(() => this.pending.delete(provider));
		this.pending.set(provider, request);
		return request;
	}

	pick(base: string, modelId: string): { model: ModelRef; pool?: string } {
		const fallback = { model: { provider: base, id: modelId } };
		const config = this.deps.pool(base);
		if (!config?.enabled) return fallback;
		let candidates = this.deps
			.candidates(base)
			.filter((id) => !config.exclude.includes(id) && this.deps.configured(id) && this.deps.hasModel(id, modelId));
		if (candidates.length < 2) return candidates[0] ? { model: { provider: candidates[0], id: modelId } } : fallback;
		const quota = config.strategy === "quota" && this.deps.isPlugin(base);
		const readings = new Map<string, Remaining>();
		if (quota) {
			for (const id of candidates) {
				const cached = this.cache.get(id);
				if (!cached || this.now() - cached.at >= 60_000) void this.usage(id).catch(() => {});
				if (cached) readings.set(id, this.deps.remaining(cached.usage, modelId));
			}
			candidates = candidates.filter((id) => !readings.get(id)?.exhausted);
		}
		const leastRecent = (a: string, b: string) => (this.picked.get(a) ?? 0) - (this.picked.get(b) ?? 0);
		candidates.sort((a, b) => {
			const x = readings.get(a),
				y = readings.get(b);
			if (!!x?.onCredits !== !!y?.onCredits) return x?.onCredits ? 1 : -1;
			if (x && y) {
				if (x.fraction !== null && y.fraction !== null && x.fraction !== y.fraction) return y.fraction - x.fraction;
				if (
					x.fraction === null &&
					y.fraction === null &&
					x.balance !== null &&
					y.balance !== null &&
					x.unit === y.unit &&
					x.balance !== y.balance
				)
					return y.balance - x.balance;
			}
			return leastRecent(a, b);
		});
		const provider = candidates[0];
		if (!provider) return fallback;
		this.picked.set(provider, ++this.sequence);
		return { model: { provider, id: modelId }, pool: base };
	}
}
