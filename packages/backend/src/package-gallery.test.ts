import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let gallery: typeof import("./package-gallery.ts");
const fetchMock = vi.fn<typeof fetch>();
const reply = (data: unknown) => new Response(JSON.stringify(data), { status: 200 });
const row = (name = "pi-example", extra = {}) => ({
	package: {
		name,
		version: "1.2.3",
		description: "Example",
		keywords: ["pi-package", "agent"],
		publisher: { username: "publisher" },
		links: { homepage: "https://example.com", repository: "https://github.com/example/repo" },
		...extra,
	},
	downloads: { monthly: 123, weekly: 20 },
	updated: "2026-12-01",
});
const doc = (manifest = {}) => ({
	"dist-tags": { latest: "1.2.3" },
	versions: {
		"1.2.3": {
			keywords: ["pi-package", "agent"],
			description: "Example",
			author: { name: "Author" },
			license: "MIT",
			repository: { url: "https://github.com/example/repo" },
			homepage: "https://example.com",
			...manifest,
		},
	},
	time: { "1.2.3": "2026-12-01" },
	readme: "# Example",
});

beforeEach(async () => {
	vi.resetModules();
	fetchMock.mockReset();
	vi.stubGlobal("fetch", fetchMock);
	gallery = await import("./package-gallery.ts");
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const page = (rows: unknown[], total = rows.length) => reply({ total, objects: rows });
const url = (call: number) => new URL(String(fetchMock.mock.calls[call]?.[0]));

describe("searchPackages", () => {
	it("maps npm rows, strips the gallery keyword and normalizes repository URLs", async () => {
		fetchMock.mockResolvedValueOnce(
			page([row("pi-a", { links: { repository: "git+https://github.com/a/b.git" }, author: { name: "Ann" } })]),
		);
		const result = await gallery.searchPackages({ query: "a" });
		expect(result).toEqual({
			total: 1,
			items: [
				{
					name: "pi-a",
					version: "1.2.3",
					description: "Example",
					author: "Ann",
					keywords: ["agent"],
					monthlyDownloads: 123,
					updated: "2026-12-01",
					homepage: undefined,
					repository: "https://github.com/a/b",
				},
			],
		});
		expect(url(0).searchParams.get("text")).toBe("keywords:pi-package a");
		expect(url(0).searchParams.get("size")).toBe("250");
	});

	it("reads up to four pages for the popular listing and dedupes", async () => {
		const full = (prefix: string) => Array.from({ length: 250 }, (_, i) => row(`${prefix}${i}`));
		fetchMock
			.mockResolvedValueOnce(page(full("a"), 2000))
			.mockResolvedValueOnce(page([...full("b").slice(1), row("a0")], 2000))
			.mockResolvedValueOnce(page(full("c"), 2000))
			.mockResolvedValueOnce(page(full("d"), 2000));
		const result = await gallery.searchPackages({});
		expect(fetchMock).toHaveBeenCalledTimes(4);
		expect(url(3).searchParams.get("from")).toBe("750");
		expect(result.total).toBe(999);
		expect(result.items).toHaveLength(50);
	});

	it("stops early when npm has no more results", async () => {
		fetchMock.mockResolvedValueOnce(page([row("pi-a")], 1));
		await gallery.searchPackages({});
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("sorts by downloads, recency or name and pages within the set", async () => {
		fetchMock.mockResolvedValueOnce(
			page([
				row("b", { date: "2026-01-01" }),
				{ ...row("c", { date: "2026-03-01" }), downloads: { monthly: 5 } },
				{ ...row("a", { date: "2026-02-01" }), downloads: { monthly: 900 } },
			]),
		);
		const names = async (params: Parameters<typeof gallery.searchPackages>[0]) =>
			(await gallery.searchPackages({ query: "x", ...params })).items.map((i) => i.name);
		expect(await names({})).toEqual(["a", "b", "c"]);
		expect(await names({ sort: "recent" })).toEqual(["c", "a", "b"]);
		expect(await names({ sort: "name" })).toEqual(["a", "b", "c"]);
		expect(await names({ sort: "name", offset: 1, limit: 1 })).toEqual(["b"]);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("clamps limit and offset", async () => {
		fetchMock.mockResolvedValueOnce(page(Array.from({ length: 150 }, (_, i) => row(`p${i}`))));
		expect((await gallery.searchPackages({ query: "x", limit: 1000 })).items).toHaveLength(100);
		expect((await gallery.searchPackages({ query: "x", limit: 0, offset: -5 })).items[0]?.name).toBe("p0");
	});

	it("keeps only packages matching every query term", async () => {
		fetchMock.mockResolvedValueOnce(
			page([
				{ ...row("pi-mcp-adapter"), downloads: { monthly: 9_000_000 } },
				row("@earendil-works/pi-voice"),
				row("speech", { description: "PI-Voice input" }),
				row("other", { keywords: ["pi-package", "pi-voice"] }),
			]),
		);
		const result = await gallery.searchPackages({ query: "Pi-Voice" });
		expect(result.items.map((i) => i.name).sort()).toEqual(["@earendil-works/pi-voice", "other", "speech"]);
		expect(result.total).toBe(3);
	});

	it("caches each query for an hour", async () => {
		vi.useFakeTimers();
		fetchMock.mockImplementation(async () => page([row()]));
		await gallery.searchPackages({ query: "x" });
		await gallery.searchPackages({ query: "x", sort: "name" });
		expect(fetchMock).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(60 * 60 * 1000 + 1);
		await gallery.searchPackages({ query: "x" });
		expect(fetchMock).toHaveBeenCalledTimes(2);
	});

	it("propagates npm failures", async () => {
		fetchMock.mockResolvedValueOnce(new Response("", { status: 503 }));
		await expect(gallery.searchPackages({ query: "x" })).rejects.toThrow("HTTP 503");
	});
});

describe("getPackageDetail", () => {
	it("maps the latest manifest, downloads, README, and media", async () => {
		fetchMock
			.mockResolvedValueOnce(
				reply(
					doc({
						pi: { extensions: [], image: "https://example.com/image.png", video: "http://example.com/video.mp4" },
					}),
				),
			)
			.mockResolvedValueOnce(reply({ downloads: 456 }));
		expect(await gallery.getPackageDetail("@scope/example")).toEqual({
			name: "@scope/example",
			version: "1.2.3",
			description: "Example",
			author: "Author",
			keywords: ["agent"],
			monthlyDownloads: 456,
			updated: "2026-12-01",
			homepage: "https://example.com",
			repository: "https://github.com/example/repo",
			types: ["extension"],
			license: "MIT",
			readme: "# Example",
			image: "https://example.com/image.png",
			video: "http://example.com/video.mp4",
		});
		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
			"https://registry.npmjs.org/@scope%2Fexample",
			"https://api.npmjs.org/downloads/point/last-month/@scope%2Fexample",
		]);
	});

	it.each([
		"../bad",
		"@scope/../name",
		"foo?x=1",
		"foo#bar",
		"foo%2Fbar",
		"foo/bar",
		"https://evil.com",
		"",
		"UPPER",
		".hidden",
		"a".repeat(215),
	])("rejects invalid name %s before fetching", async (name) => {
		await expect(gallery.getPackageDetail(name)).rejects.toThrow("Invalid npm package name");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("requires the keyword on the latest version", async () => {
		fetchMock.mockResolvedValue(reply({ ...doc({ keywords: [] }), keywords: ["pi-package"] }));
		await expect(gallery.getPackageDetail("example")).rejects.toThrow(
			"latest version must have the pi-package keyword",
		);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("truncates README, rejects relative and non-http media, and tolerates downloads failure", async () => {
		fetchMock
			.mockResolvedValueOnce(
				reply({
					...doc({ pi: { image: "./image.png", video: "javascript:alert(1)" } }),
					readme: "x".repeat(300 * 1024),
				}),
			)
			.mockRejectedValueOnce(new Error("offline"));
		const detail = await gallery.getPackageDetail("example");
		expect(detail.readme).toHaveLength(200 * 1024);
		expect(detail.image).toBeUndefined();
		expect(detail.video).toBeUndefined();
		expect(detail.monthlyDownloads).toBeUndefined();
	});

	it("caches detail for fifteen minutes", async () => {
		vi.useFakeTimers();
		fetchMock.mockImplementation(async (url) =>
			String(url).includes("api.npmjs.org") ? reply({ downloads: 1 }) : reply(doc()),
		);
		await gallery.getPackageDetail("example");
		await gallery.getPackageDetail("example");
		expect(fetchMock).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(15 * 60 * 1000);
		await gallery.getPackageDetail("example");
		expect(fetchMock).toHaveBeenCalledTimes(4);
	});
});
