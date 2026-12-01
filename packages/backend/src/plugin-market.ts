import type { PluginDetail, PluginInfo, PluginMarketItem, PluginUpdateInfo } from "@argon/shared";

const MARKET_URL = "https://raw.githubusercontent.com/magpie-community/plugins/main/registry.json";
const NPM_REGISTRY = "https://registry.npmjs.org";
const NPM_DOWNLOADS = "https://api.npmjs.org";
const WITHDRAWN = "@magpie-community/opencode-antigravity-auth";
const COMMUNITY_AUTH_RE = /^@magpie-community\/opencode-[a-z0-9-]+-auth$/;

const MARKET_TTL_MS = 30 * 60 * 1000;
const META_TTL_MS = 15 * 60 * 1000;

interface MarketListing {
	package: string;
	name: string;
	icon?: string;
	providers?: string[];
	community?: boolean;
	kind?: string;
	summary?: { en?: string; zh?: string };
}

interface NpmMeta {
	version: string;
	description: string;
	license: string;
	homepage: string;
	repository: string;
	modified: string;
	iconUrl: string;
	readme: string;
}

const BUILTIN_MARKET: MarketListing[] = [
	{
		package: "@magpie-community/opencode-workbuddy-auth",
		name: "WorkBuddy",
		icon: "workbuddy-color",
		providers: ["workbuddy", "workbuddy-ai"],
		community: true,
		summary: {
			en: "WorkBuddy's China build (CodeBuddy plan) and its international build.",
			zh: "WorkBuddy 国内版（CodeBuddy 套餐）与国际版。",
		},
	},
	{
		package: "@magpie-community/opencode-zcode-auth",
		name: "ZCode",
		icon: "zcode",
		providers: ["zcode"],
		community: true,
		summary: {
			en: "Z.ai and BigModel GLM Coding Plan, with team seats.",
			zh: "Z.ai 与智谱 GLM Coding Plan，支持团队席位。",
		},
	},
	{
		package: "@magpie-community/opencode-qoder-auth",
		name: "Qoder",
		icon: "qoder",
		providers: ["qoder", "qoder-cn", "qwenwork", "qwenwork-enterprise"],
		community: true,
		summary: {
			en: "Your Qoder subscription: international (qoder.com) or Qoder CN (qoder.cn), plus QwenWork.",
			zh: "用 Qoder 设备登录使用 Qoder 订阅：国际版（qoder.com）与 Qoder 中国版（qoder.cn），也支持千问办公。",
		},
	},
	{
		package: "@magpie-community/opencode-zen-free-auth",
		name: "OpenCode Zen Free",
		icon: "opencode",
		providers: ["opencode-zen-free"],
		community: true,
		summary: {
			en: "OpenCode Zen's free models with the public credential, automatic discovery and native streaming protocols.",
			zh: "使用 public 凭证接入 OpenCode Zen 免费模型，自动发现模型并支持原生流式协议。",
		},
	},
	{
		package: "@magpie-community/opencode-kiro-auth",
		name: "Kiro",
		icon: "kiro-color",
		providers: ["kiro"],
		community: true,
		summary: {
			en: "Kiro Free, Pro, Pro+ and Power — Kiro's sign-in, kiro-cli's, or an API key.",
			zh: "Kiro Free、Pro、Pro+ 与 Power：Kiro 登录、沿用 kiro-cli 的登录，或 API key。",
		},
	},
	{
		package: "@magpie-community/opencode-grok-auth",
		name: "Grok",
		icon: "xai",
		providers: ["grok"],
		community: true,
		summary: {
			en: "SuperGrok and X Premium+, through the Grok Build CLI's sign-in.",
			zh: "通过 Grok Build CLI 的登录使用 SuperGrok 和 X Premium+。",
		},
	},
	{
		package: "@magpie-community/opencode-cursor-auth",
		name: "Cursor",
		icon: "cursor",
		providers: ["cursor"],
		community: true,
		summary: {
			en: "Cursor Pro, Pro+, Ultra and Teams — every model your plan has, with tool calls.",
			zh: "Cursor Pro、Pro+、Ultra 与 Teams：套餐里的所有模型，支持工具调用。",
		},
	},
	{
		package: "@magpie-community/opencode-devin-auth",
		name: "Devin",
		icon: "devin",
		providers: ["devin"],
		community: true,
		summary: {
			en: "Devin's models with your Devin account — a browser sign-in or the devin CLI's.",
			zh: "用 Devin 账号使用 Devin 的模型：浏览器登录，或沿用 devin CLI 的登录。",
		},
	},
	{
		package: "@magpie-community/opencode-zed-auth",
		name: "Zed",
		icon: "zed",
		providers: ["zed"],
		community: true,
		summary: {
			en: "Claude, GPT, Gemini and Grok hosted by Zed, on your Zed plan.",
			zh: "用 Zed 订阅使用 Zed 托管的 Claude、GPT、Gemini 和 Grok。",
		},
	},
	{
		package: "@magpie-community/opencode-factory-auth",
		name: "Factory",
		icon: "factory",
		providers: ["factory"],
		community: true,
		summary: {
			en: "Factory's Droid subscription: 30 models from Anthropic, OpenAI, xAI and open labs.",
			zh: "Factory Droid 订阅：Anthropic、OpenAI、xAI 及开源模型共 30 个。",
		},
	},
	{
		package: "@magpie-community/opencode-commandcode-auth",
		name: "Command Code",
		icon: "commandcode",
		providers: ["commandcode-plan"],
		community: true,
		summary: {
			en: "Command Code plans — Pro, GOAT, Max, Ultra, Go and Teams.",
			zh: "Command Code 各档套餐：Pro、GOAT、Max、Ultra、Go 和 Teams。",
		},
	},
	{
		package: "@magpie-community/opencode-mimo-auth",
		name: "Xiaomi MiMo",
		icon: "mimocode",
		providers: ["mimo-app"],
		community: true,
		summary: {
			en: "Xiaomi MiMo models with your Xiaomi account.",
			zh: "用小米账号使用小米 MiMo 模型。",
		},
	},
];

let marketCache: { at: number; list: MarketListing[] | null } = { at: 0, list: null };
const npmMetaCache = new Map<string, { at: number; data: NpmMeta }>();
const downloadsCache = new Map<string, { at: number; weekly: number }>();

function isSupportedPackage(pkgName: string): boolean {
	return COMMUNITY_AUTH_RE.test(pkgName) && pkgName !== WITHDRAWN;
}

function normalizeIconUrl(value: unknown): string {
	if (typeof value !== "string") return "";
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > 3 * 512 * 1024) return "";
	const lower = trimmed.toLowerCase();
	if (lower.startsWith("https://") || lower.startsWith("data:image/")) return trimmed;
	return "";
}

function normalizeRepoUrl(repo: unknown): string {
	let raw = typeof repo === "string" ? repo : ((repo as { url?: string } | null)?.url ?? "");
	raw = raw
		.trim()
		.replace(/^git\+/, "")
		.replace(/\.git$/, "");
	if (!raw) return "";
	if (raw.startsWith("git://github.com/")) raw = `https://github.com/${raw.slice("git://github.com/".length)}`;
	if (raw.startsWith("ssh://git@github.com/")) raw = `https://github.com/${raw.slice("ssh://git@github.com/".length)}`;
	if (raw.startsWith("github:")) raw = `https://github.com/${raw.slice("github:".length)}`;
	return /^https?:\/\//i.test(raw) ? raw : "";
}

function normalizeLicense(lic: unknown): string {
	if (typeof lic === "string") return lic;
	if (lic && typeof (lic as { type?: unknown }).type === "string") return (lic as { type: string }).type;
	return "";
}

function splitSpec(spec: string): { name: string; version: string } {
	const idx = spec.lastIndexOf("@");
	if (idx > 0) return { name: spec.slice(0, idx), version: spec.slice(idx + 1) };
	return { name: spec, version: "" };
}

function fallbackDisplayName(pkgName: string): string {
	const short = pkgName.replace(/^@magpie-community\/opencode-/, "").replace(/-auth(?:@.*)?$/, "");
	return short
		.split("-")
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
}

async function fetchJson<T>(url: string, timeoutMs = 6000): Promise<T> {
	const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	return (await res.json()) as T;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	let next = 0;
	async function worker(): Promise<void> {
		while (next < items.length) {
			const idx = next++;
			const item = items[idx];
			if (item !== undefined) results[idx] = await fn(item, idx);
		}
	}
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
	return results;
}

async function fetchMarketListings(): Promise<MarketListing[]> {
	const now = Date.now();
	if (marketCache.list && now - marketCache.at < MARKET_TTL_MS) return marketCache.list;
	try {
		const data = await fetchJson<{ plugins?: MarketListing[] }>(MARKET_URL, 5000);
		const filtered = (data.plugins ?? []).filter(
			(p) => p && typeof p.package === "string" && !p.kind && isSupportedPackage(p.package),
		);
		if (filtered.length > 0) {
			marketCache = { at: now, list: filtered };
			return filtered;
		}
	} catch {
		// Fall back to built-in market snapshot when GitHub is unreachable.
	}
	marketCache = { at: now, list: BUILTIN_MARKET };
	return BUILTIN_MARKET;
}

async function fetchNpmMeta(pkgName: string, force = false): Promise<NpmMeta | null> {
	const now = Date.now();
	const cached = npmMetaCache.get(pkgName);
	if (!force && cached && now - cached.at < META_TTL_MS) return cached.data;
	try {
		const data = await fetchJson<Record<string, unknown>>(`${NPM_REGISTRY}/${encodeURIComponent(pkgName)}`, 6000);
		const distTags = data["dist-tags"] as Record<string, string> | undefined;
		const latest = distTags?.latest ?? "";
		const versions = data.versions as Record<string, Record<string, unknown>> | undefined;
		const latestPkg = latest ? versions?.[latest] : undefined;
		const time = data.time as Record<string, string> | undefined;
		const magpieField = latestPkg?.magpie as { icon?: unknown } | undefined;
		const readmeRaw = typeof data.readme === "string" ? data.readme.trim() : "";
		const homepage = latestPkg?.homepage ?? data.homepage;
		const meta: NpmMeta = {
			version: latest,
			description: String(latestPkg?.description ?? data.description ?? ""),
			license: normalizeLicense(latestPkg?.license ?? data.license),
			homepage: typeof homepage === "string" ? homepage : "",
			repository: normalizeRepoUrl(latestPkg?.repository ?? data.repository),
			modified: (latest ? time?.[latest] : undefined) ?? time?.modified ?? "",
			iconUrl: normalizeIconUrl(magpieField?.icon),
			readme: readmeRaw ? readmeRaw.slice(0, 2400) : "",
		};
		npmMetaCache.set(pkgName, { at: now, data: meta });
		return meta;
	} catch {
		return cached?.data ?? null;
	}
}

async function fetchWeeklyDownloads(pkgName: string, force = false): Promise<number> {
	const now = Date.now();
	const cached = downloadsCache.get(pkgName);
	if (!force && cached && now - cached.at < META_TTL_MS) return cached.weekly;
	try {
		const data = await fetchJson<{ downloads?: number }>(
			`${NPM_DOWNLOADS}/downloads/point/last-week/${encodeURIComponent(pkgName)}`,
			5000,
		);
		const weekly = typeof data.downloads === "number" && Number.isFinite(data.downloads) ? data.downloads : 0;
		downloadsCache.set(pkgName, { at: now, weekly });
		return weekly;
	} catch {
		return cached?.weekly ?? 0;
	}
}

function buildItem(
	listing: MarketListing | null,
	npmMeta: NpmMeta | null,
	weekly: number,
	fallback?: { name: string; version: string; description?: string },
): PluginMarketItem {
	const name = listing?.package ?? fallback?.name ?? "";
	return {
		name,
		version: npmMeta?.version || fallback?.version || "",
		description: npmMeta?.description || fallback?.description || undefined,
		displayName: listing?.name || fallbackDisplayName(name),
		icon: listing?.icon || undefined,
		iconUrl: npmMeta?.iconUrl || undefined,
		community: Boolean(listing?.community || name.startsWith("@magpie-community/")),
		providers: listing?.providers,
		summaryZh: listing?.summary?.zh || undefined,
		summaryEn: listing?.summary?.en || undefined,
		weekly,
		license: npmMeta?.license || undefined,
		homepage: npmMeta?.homepage || undefined,
		repository: npmMeta?.repository || undefined,
		modified: npmMeta?.modified || undefined,
	};
}

export async function getPluginMarketCatalog(
	query: string,
	npmSearch?: (q: string) => Promise<{ name: string; version: string; description?: string }[]>,
): Promise<PluginMarketItem[]> {
	const listings = await fetchMarketListings();
	const byPkg = new Map<
		string,
		{ listing: MarketListing | null; fallback?: { name: string; version: string; description?: string } }
	>();
	for (const l of listings) byPkg.set(l.package, { listing: l });

	const q = query.trim();
	if (q && npmSearch) {
		try {
			const searchItems = await npmSearch(q);
			for (const item of searchItems) {
				if (!isSupportedPackage(item.name)) continue;
				const existing = byPkg.get(item.name);
				if (existing) existing.fallback = item;
				else byPkg.set(item.name, { listing: null, fallback: item });
			}
		} catch {
			// Keep market listings even if npm search fails.
		}
	}

	const entries = Array.from(byPkg.entries());
	const items = await mapLimit(entries, 6, async ([pkgName, { listing, fallback }]) => {
		const [npmMeta, weekly] = await Promise.all([fetchNpmMeta(pkgName), fetchWeeklyDownloads(pkgName)]);
		return buildItem(listing, npmMeta, weekly, fallback);
	});

	items.sort((a, b) => {
		const diff = (b.weekly ?? 0) - (a.weekly ?? 0);
		if (diff !== 0) return diff;
		return (a.displayName ?? a.name).localeCompare(b.displayName ?? b.name);
	});

	if (!q) return items;
	const lower = q.toLowerCase();
	return items.filter(
		(item) =>
			item.name.toLowerCase().includes(lower) ||
			(item.displayName?.toLowerCase().includes(lower) ?? false) ||
			(item.summaryZh?.toLowerCase().includes(lower) ?? false) ||
			(item.summaryEn?.toLowerCase().includes(lower) ?? false) ||
			(item.description?.toLowerCase().includes(lower) ?? false) ||
			(item.providers?.some((p) => p.toLowerCase().includes(lower)) ?? false),
	);
}

export async function getPluginDetail(pkgName: string): Promise<PluginDetail> {
	const { name } = splitSpec(pkgName.trim());
	const listings = await fetchMarketListings();
	const listing = listings.find((l) => l.package === name) ?? null;
	const [npmMeta, weekly] = await Promise.all([fetchNpmMeta(name), fetchWeeklyDownloads(name)]);
	return {
		...buildItem(listing, npmMeta, weekly),
		readme: npmMeta?.readme || undefined,
	};
}

export async function checkPluginUpdates(
	installed: PluginInfo[],
): Promise<{ checkedAt: string; updates: PluginUpdateInfo[] }> {
	const managed = installed.filter((p) => p.managed);
	const updates = await mapLimit(managed, 6, async (entry): Promise<PluginUpdateInfo> => {
		const { name, version: currentVersion } = splitSpec(entry.spec);
		if (!isSupportedPackage(name)) {
			return { spec: entry.spec, name, currentVersion, latestVersion: "", hasUpdate: false };
		}
		const meta = await fetchNpmMeta(name, true);
		const latestVersion = meta?.version ?? "";
		return {
			spec: entry.spec,
			name,
			currentVersion,
			latestVersion,
			hasUpdate: Boolean(latestVersion && currentVersion && latestVersion !== currentVersion),
		};
	});
	return { checkedAt: new Date().toISOString(), updates };
}
