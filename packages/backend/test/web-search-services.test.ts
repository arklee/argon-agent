import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ArgonSettingsStore } from "../src/settings.ts";
import { WebSearchKeyStore, webSearchKeys } from "../src/web-search/keys.ts";
import { services } from "../src/web-search/services/index.ts";
import { toHit } from "../src/web-search/types.ts";

const fetchMock = vi.fn<typeof fetch>();
const signal = new AbortController().signal;
const query = { query: "argon & pi", maxResults: 8, apiKey: "secret-key", signal };
afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

it("maps Brave hits and sends query/count with its subscription header", async () => {
	vi.stubGlobal(
		"fetch",
		fetchMock.mockReset().mockResolvedValue(
			Response.json({
				web: {
					results: [
						{ title: "Doc", url: "https://example.com", description: "  hello\n world " },
						{ url: "javascript:alert(1)" },
						{ url: "https://example.org" },
					],
				},
			}),
		),
	);
	expect(await services[0].search(query)).toEqual([
		{ title: "Doc", url: "https://example.com", snippet: "hello world" },
		{ title: "https://example.org", url: "https://example.org", snippet: "" },
	]);
	const [url, init] = fetchMock.mock.calls[0]!;
	expect(new URL(String(url)).origin + new URL(String(url)).pathname).toBe(
		"https://api.search.brave.com/res/v1/web/search",
	);
	expect(new URL(String(url)).searchParams.get("q")).toBe(query.query);
	expect(new URL(String(url)).searchParams.get("count")).toBe("8");
	expect(init).toMatchObject({ headers: { "X-Subscription-Token": query.apiKey, Accept: "application/json" }, signal });
});

it("maps Tavily search and extraction including failures", async () => {
	vi.stubGlobal(
		"fetch",
		fetchMock
			.mockReset()
			.mockResolvedValueOnce(
				Response.json({ results: [{ title: "Doc", url: "https://example.com", content: "A\n B" }] }),
			)
			.mockResolvedValueOnce(
				Response.json({
					results: [{ url: "https://example.com", raw_content: "Full text" }],
					failed_results: [{ url: "https://bad.example", error: "bad secret-key" }],
				}),
			),
	);
	expect(await services[1].search(query)).toEqual([{ title: "Doc", url: "https://example.com", snippet: "A B" }]);
	expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.tavily.com/search");
	expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
		method: "POST",
		headers: { Authorization: "Bearer secret-key", "Content-Type": "application/json" },
		body: JSON.stringify({ query: query.query, max_results: 8 }),
		signal,
	});
	const urls = ["https://example.com", "https://bad.example"];
	expect(await services[1].fetch!({ urls, apiKey: query.apiKey, signal })).toEqual({
		pages: [{ url: urls[0], content: "Full text" }],
		failed: [{ url: urls[1], error: "bad [REDACTED]" }],
	});
	expect(fetchMock.mock.calls[1]?.[0]).toBe("https://api.tavily.com/extract");
	expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
		method: "POST",
		headers: { Authorization: "Bearer secret-key" },
		body: JSON.stringify({ urls }),
		signal,
	});
});

it("maps Bocha's envelope and alternate hit fields", async () => {
	vi.stubGlobal(
		"fetch",
		fetchMock.mockReset().mockResolvedValue(
			Response.json({
				code: 200,
				data: {
					webPages: {
						value: [
							{ name: "One", url: "https://one.example", summary: "a\n b" },
							{ title: "Two", url: "https://two.example", snippet: "c" },
						],
					},
				},
			}),
		),
	);
	expect(await services[2].search(query)).toEqual([
		{ title: "One", url: "https://one.example", snippet: "a b" },
		{ title: "Two", url: "https://two.example", snippet: "c" },
	]);
	expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.bochaai.com/v1/web-search");
	expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
		method: "POST",
		headers: { Authorization: "Bearer secret-key", "Content-Type": "application/json" },
		body: JSON.stringify({ query: query.query, count: 8, summary: true }),
		signal,
	});
	fetchMock.mockResolvedValueOnce(Response.json({ code: 403, msg: "invalid secret-key" }));
	await expect(services[2].search(query)).rejects.toThrow("invalid [REDACTED]");
});

for (const service of services) {
	it(`${service.id} redacts keys in HTTP, transport and JSON parse errors`, async () => {
		vi.stubGlobal("fetch", fetchMock.mockReset());
		fetchMock.mockResolvedValueOnce(new Response("bad secret-key", { status: 401 }));
		await expect(service.search(query)).rejects.toThrow("HTTP 401: bad [REDACTED]");
		fetchMock.mockRejectedValueOnce(new Error("network secret-key"));
		await expect(service.search(query)).rejects.toThrow("network [REDACTED]");
		fetchMock.mockResolvedValueOnce(new Response("secret-key is invalid JSON"));
		await expect(service.search(query)).rejects.not.toThrow(query.apiKey);
	});
}

it("rejects invalid URLs and normalizes titles and snippets", () => {
	for (const url of [undefined, "bad", "file:///tmp/a", "ftp://example.com"]) expect(toHit("x", url, "x")).toEqual([]);
	expect(toHit("  ", "https://example.com", " A \t B\nC ")).toEqual([
		{ title: "https://example.com", url: "https://example.com", snippet: "A B C" },
	]);
});

it("stores keys privately, serializes writes, prefers stored keys and falls back to env after removal", async () => {
	const home = await mkdtemp(join(tmpdir(), "argon-search-keys-"));
	try {
		const store = new WebSearchKeyStore(home, { BRAVE_API_KEY: " env-key " });
		expect(store.resolve("brave")).toEqual({ key: "env-key", source: "env" });
		await Promise.all([store.set("brave", " stored-key "), store.set("tavily", "tavily-key")]);
		expect(store.resolve("brave")).toEqual({ key: "stored-key", source: "stored" });
		expect(store.resolve("tavily")?.key).toBe("tavily-key");
		expect((await stat(join(home, "web-search-keys.json"))).mode & 0o777).toBe(0o600);
		expect(JSON.stringify(store.list())).not.toContain("stored-key");
		expect(store.list().map((s) => s.id)).toEqual(["brave", "tavily", "bocha"]);
		expect(store.list()[0]).toMatchObject({ configured: true, keySource: "stored" });
		await store.set("brave", null);
		expect(store.resolve("brave")).toEqual({ key: "env-key", source: "env" });
		expect(await readFile(join(home, "web-search-keys.json"), "utf8")).not.toContain("stored-key");
		expect(() => store.set("unknown", "x")).toThrow("Unknown");
		expect(() => store.set("bocha", "  ")).toThrow("empty");
		expect(webSearchKeys(home)).toBe(webSearchKeys(home));
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});

it("sanitizes service settings and preserves them across reload", async () => {
	const home = await mkdtemp(join(tmpdir(), "argon-search-settings-"));
	try {
		const store = new ArgonSettingsStore(home);
		await store.update({ webSearch: { mode: "service", service: " tavily " } });
		const reloaded = new ArgonSettingsStore(home);
		await reloaded.load();
		expect(reloaded.get().webSearch).toEqual({ mode: "service", service: "tavily" });
		await store.update({ webSearch: { service: "  " } });
		expect(store.get().webSearch).toEqual({ mode: "service" });
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});
