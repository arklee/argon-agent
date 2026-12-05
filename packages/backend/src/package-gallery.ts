import type {
	MethodParams,
	MethodResult,
	PiPackageDetail,
	PiPackageResourceType,
	PiPackageSort,
	PiPackageSummary,
} from "@argon/shared";

const REGISTRY = "https://registry.npmjs.org";
const CACHE_LIMIT = 500;
const SEARCH_TTL = 60 * 60 * 1000;
/** npm search returns at most 250 per request: the popular listing takes 4, a query 1. */
const NPM_PAGE = 250;
const POPULAR_PAGES = 4;
const DETAIL_TTL = 15 * 60 * 1000;
const RESOURCE_KEYS = {
	extensions: "extension",
	skills: "skill",
	prompts: "prompt",
	themes: "theme",
} as const;

type SearchResult = MethodResult<"packages.search">;
type JsonObject = Record<string, unknown>;
interface CacheEntry<T> {
	at: number;
	data: T;
}
const searchCache = new Map<string, CacheEntry<PiPackageSummary[]>>();
const detailCache = new Map<string, CacheEntry<PiPackageDetail>>();

function cacheSet<T>(cache: Map<string, T>, key: string, value: T): void {
	cache.delete(key);
	cache.set(key, value);
	if (cache.size > CACHE_LIMIT) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
}

function object(value: unknown): JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function string(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function keywords(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function validateName(name: string): void {
	if (
		typeof name !== "string" ||
		name.length > 214 ||
		!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name)
	) {
		throw new Error("Invalid npm package name");
	}
}

function encodedName(name: string): string {
	validateName(name);
	return encodeURIComponent(name).replace(/^%40/, "@");
}

async function fetchJson(url: string): Promise<JsonObject> {
	const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
	if (!response.ok) throw new Error(`npm gallery request failed: HTTP ${response.status}`);
	return object(await response.json());
}

function resourceTypes(manifest: JsonObject): PiPackageResourceType[] | undefined {
	if (manifest.pi === undefined || manifest.pi === null || typeof manifest.pi !== "object") return undefined;
	const pi = object(manifest.pi);
	return (Object.keys(RESOURCE_KEYS) as (keyof typeof RESOURCE_KEYS)[])
		.filter((key) => Object.hasOwn(pi, key))
		.map((key) => RESOURCE_KEYS[key]);
}

function integer(value: number | undefined, fallback: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, Math.trunc(value === undefined || Number.isNaN(value) ? fallback : value)));
}

const SORTS: Record<PiPackageSort, (a: PiPackageSummary, b: PiPackageSummary) => number> = {
	downloads: (a, b) => (b.monthlyDownloads ?? 0) - (a.monthlyDownloads ?? 0),
	recent: (a, b) => (b.updated ?? "").localeCompare(a.updated ?? ""),
	name: (a, b) => a.name.localeCompare(b.name),
};

export async function searchPackages(params: MethodParams<"packages.search">): Promise<SearchResult> {
	const query = (params.query ?? "").trim();
	const limit = integer(params.limit, 50, 1, 100);
	const offset = integer(params.offset, 0, 0, Number.MAX_SAFE_INTEGER);
	const sort = SORTS[params.sort ?? "downloads"] ?? SORTS.downloads;
	const all = [...(await candidates(query))].sort(sort);
	return { total: all.length, items: all.slice(offset, offset + limit) };
}

/** The set a query sorts and pages within: npm's best matches, or the most popular packages. */
async function candidates(query: string): Promise<PiPackageSummary[]> {
	const cached = searchCache.get(query);
	if (cached && Date.now() - cached.at < SEARCH_TTL) return cached.data;
	const pages = query ? 1 : POPULAR_PAGES;
	const seen = new Map<string, PiPackageSummary>();
	for (let page = 0; page < pages; page++) {
		const { items, total } = await searchNpm(query, page * NPM_PAGE, NPM_PAGE);
		for (const item of items) if (item.name && !seen.has(item.name)) seen.set(item.name, item);
		if (items.length < NPM_PAGE || (page + 1) * NPM_PAGE >= total) break;
	}
	// npm matches loosely (and pads results with popular packages); keep only real matches, as pi.dev does.
	const data = query ? [...seen.values()].filter((item) => matches(item, query)) : [...seen.values()];
	cacheSet(searchCache, query, { at: Date.now(), data });
	return data;
}

/** Every whitespace-separated term occurs in the name, description, author or keywords (case-insensitive). */
function matches(item: PiPackageSummary, query: string): boolean {
	const haystack = [item.name, item.description, item.author, ...(item.keywords ?? [])].join(" ").toLowerCase();
	return query
		.toLowerCase()
		.split(/\s+/)
		.every((term) => haystack.includes(term));
}

async function searchNpm(
	query: string,
	offset: number,
	limit: number,
): Promise<{ total: number; items: PiPackageSummary[] }> {
	const text = encodeURIComponent(`keywords:pi-package ${query}`.trim());
	const data = await fetchJson(`${REGISTRY}/-/v1/search?text=${text}&size=${limit}&from=${offset}`);
	const objects = Array.isArray(data.objects) ? data.objects : [];
	const items = objects.map((entry): PiPackageSummary => {
		const row = object(entry);
		const pkg = object(row.package);
		const links = object(pkg.links);
		const downloads = object(row.downloads);
		return {
			name: string(pkg.name) ?? "",
			version: string(pkg.version) ?? "",
			description: string(pkg.description),
			author: string(object(pkg.author).name) ?? string(object(pkg.publisher).username),
			keywords: keywords(pkg.keywords).filter((word) => word !== "pi-package"),
			monthlyDownloads: typeof downloads.monthly === "number" ? downloads.monthly : undefined,
			updated: string(pkg.date) ?? string(row.updated),
			homepage: string(links.homepage),
			repository: repositoryUrl(string(links.repository)),
		};
	});
	return { total: typeof data.total === "number" ? data.total : 0, items };
}

/** `git+https://host/x.git`, `git://host/x`, `github:user/repo` → a browsable https URL. */
function repositoryUrl(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const shorthand = /^(?:github:)?([\w.-]+\/[\w.-]+)$/.exec(value);
	if (shorthand) return `https://github.com/${shorthand[1]}`;
	const url = value
		.replace(/^git\+/, "")
		.replace(/^git:\/\//, "https://")
		.replace(/^ssh:\/\/git@/, "https://")
		.replace(/\.git$/, "");
	return mediaUrl(url);
}

function mediaUrl(value: unknown): string | undefined {
	if (typeof value !== "string" || !/^https?:\/\//i.test(value)) return undefined;
	try {
		const url = new URL(value);
		return url.protocol === "http:" || url.protocol === "https:" ? value : undefined;
	} catch {
		return undefined;
	}
}

export async function getPackageDetail(name: string): Promise<PiPackageDetail> {
	const encoded = encodedName(name);
	const cached = detailCache.get(name);
	if (cached && Date.now() - cached.at < DETAIL_TTL) return cached.data;
	const doc = await fetchJson(`${REGISTRY}/${encoded}`);
	const version = string(object(doc["dist-tags"]).latest);
	const manifest = object(object(doc.versions)[version ?? ""]);
	if (!version || !keywords(manifest.keywords).includes("pi-package")) {
		throw new Error(`Package "${name}" is not a pi package: latest version must have the pi-package keyword`);
	}
	let monthlyDownloads: number | undefined;
	try {
		const downloads = await fetchJson(`https://api.npmjs.org/downloads/point/last-month/${encoded}`);
		if (typeof downloads.downloads === "number") monthlyDownloads = downloads.downloads;
	} catch {
		// Download counts are optional metadata.
	}
	const repository = manifest.repository ?? doc.repository;
	const license = manifest.license ?? doc.license;
	const pi = object(manifest.pi);
	const detail: PiPackageDetail = {
		name,
		version,
		description: string(manifest.description ?? doc.description),
		author:
			string(object(manifest.author).name) ??
			string(manifest.author) ??
			string(object(manifest.publisher).username) ??
			string(object(manifest._npmUser).name) ??
			string(object(doc.author).name) ??
			string(doc.author),
		keywords: keywords(manifest.keywords).filter((word) => word !== "pi-package"),
		monthlyDownloads,
		updated: string(object(doc.time)[version]) ?? string(object(doc.time).modified),
		homepage: string(manifest.homepage ?? doc.homepage),
		repository: repositoryUrl(string(repository) ?? string(object(repository).url)),
		types: resourceTypes(manifest),
		license: string(license) ?? string(object(license).type),
		readme: string(doc.readme ?? manifest.readme)?.slice(0, 200 * 1024),
		image: mediaUrl(pi.image),
		video: mediaUrl(pi.video),
	};
	cacheSet(detailCache, name, { at: Date.now(), data: detail });
	return detail;
}
