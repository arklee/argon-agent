import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { reconcileFeatures } from "../src/model-features.ts";
import { ArgonSettingsStore } from "../src/settings.ts";
import { createWebSearchExtension, webSearchAvailability } from "../src/web-search/index.ts";
import { webSearchKeys } from "../src/web-search/keys.ts";

const homes: string[] = [];
const fetchMock = vi.fn<typeof fetch>();
afterEach(async () => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});
async function setup(service = "tavily", key: string | null = "test-service-key") {
	const home = await mkdtemp(join(tmpdir(), "argon-service-tool-"));
	homes.push(home);
	for (const name of ["BRAVE_API_KEY", "TAVILY_API_KEY", "BOCHA_API_KEY"]) vi.stubEnv(name, "");
	vi.stubGlobal("fetch", fetchMock.mockReset());
	const settings = new ArgonSettingsStore(home);
	await settings.update({ webSearch: { mode: "service", service } });
	if (key) await webSearchKeys(home).set(service, key);
	const tools = new Map<string, ToolDefinition>();
	const handlers = new Map<string, () => Promise<void>>();
	let enabled = true;
	createWebSearchExtension(
		settings,
		() => enabled,
	)({
		registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
		on: (name: string, handler: () => Promise<void>) => handlers.set(name, handler),
		getThinkingLevel: () => "off",
	} as unknown as ExtensionAPI);
	const ctx = {
		model: { provider: "openrouter", id: "unsupported", api: "openai-completions" },
		modelRegistry: { find: () => undefined, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "native-key" }) },
		sessionManager: { getSessionId: () => "test" },
	} as unknown as ExtensionToolContext;
	return {
		settings,
		ctx,
		tools,
		handlers,
		disable: () => {
			enabled = false;
		},
		run: (name: string, urls?: string[], update = vi.fn(), signal?: AbortSignal) =>
			tools.get(name)!.execute("id", { query: "argon", ...(urls ? { urls } : {}) }, signal, update, ctx),
		availability: () => webSearchAvailability(settings, ctx.model, ctx.modelRegistry),
	};
}
const text = (result: Awaited<ReturnType<ToolDefinition["execute"]>>) => (result.content[0] as { text: string }).text;

it("searches independently of model and appends fetched URLs with progress and details", async () => {
	const s = await setup();
	fetchMock
		.mockResolvedValueOnce(
			Response.json({ results: [{ title: "Argon", url: "https://example.com", content: "Search summary" }] }),
		)
		.mockResolvedValueOnce(Response.json({ results: [{ url: "https://page.example", raw_content: "Page content" }] }));
	const update = vi.fn();
	const result = await s.run("web_search", ["https://page.example"], update);
	expect(text(result)).toContain("# argon — Tavily\n\n1. [Argon](https://example.com)\n   Search summary");
	expect(text(result)).toContain("## [https://page.example](https://page.example)\n\nPage content");
	expect(result.details).toEqual({
		service: "tavily",
		query: "argon",
		results: [{ title: "Argon", url: "https://example.com", snippet: "Search summary" }],
	});
	expect(update).toHaveBeenCalled();
	expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ query: "argon", max_results: 8 });
	expect(s.availability()).toMatchObject({ search: true, urlContext: true });
});

it("reports unread URLs for a search-only service without another request", async () => {
	const s = await setup("brave");
	fetchMock.mockResolvedValueOnce(Response.json({ web: { results: [] } }));
	expect(text(await s.run("web_search", ["https://example.com"]))).toContain("URLs were not read");
	expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("reads Tavily pages, reports failed URLs, and truncates the overall output", async () => {
	const s = await setup();
	fetchMock.mockResolvedValueOnce(
		Response.json({
			results: [{ url: "https://example.com", raw_content: "Body" }],
			failed_results: [{ url: "https://bad.example", error: "not found" }],
		}),
	);
	const result = await s.run("url_context", ["https://example.com", "https://bad.example"]);
	expect(text(result)).toContain("## [https://example.com](https://example.com)\n\nBody");
	expect(text(result)).toContain("https://bad.example: not found");
	expect(result.details).toMatchObject({
		service: "tavily",
		failed: [{ url: "https://bad.example", error: "not found" }],
	});
	fetchMock.mockResolvedValueOnce(
		Response.json({ results: [{ url: "https://example.com", raw_content: "line\n".repeat(10_000) }] }),
	);
	expect(text(await s.run("url_context", ["https://example.com"]))).toContain("[Truncated]");
});

it.each(["brave", "tavily"])("falls back to the current native model when %s cannot retrieve URLs", async (service) => {
	const s = await setup(service, null);
	Object.assign(s.ctx, {
		model: {
			provider: "google",
			id: "gemini-2.5-flash",
			api: "google-generative-ai",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		},
	});
	expect(s.availability()).toMatchObject({ search: false, urlContext: true });
	fetchMock.mockResolvedValueOnce(
		new Response('data: {"candidates":[{"content":{"parts":[{"text":"Native page"}]}}]}\n\ndata: [DONE]\n\n', {
			headers: { "Content-Type": "text/event-stream" },
		}),
	);
	expect(text(await s.run("url_context", ["https://example.com"]))).toContain("Native page");
	expect(String(fetchMock.mock.calls[0]?.[0])).toContain("generativelanguage.googleapis.com");
});

it("errors clearly for missing keys, unknown services and unavailable URL context without fallback requests", async () => {
	const s = await setup("brave", null);
	expect(s.availability()).toMatchObject({ search: false, urlContext: false });
	await expect(s.run("web_search")).rejects.toThrow("Argon Settings → General → Web Search");
	await expect(s.run("url_context", ["https://example.com"])).rejects.toThrow("does not support native web search");
	await s.settings.update({ webSearch: { service: "unknown" } });
	await expect(s.run("web_search")).rejects.toThrow("Unknown or unselected");
	expect(fetchMock).not.toHaveBeenCalled();
});

it("refreshes availability on key/settings changes and preserves dedicated service search alongside Codex", async () => {
	const s = await setup("brave", null);
	const options = {
		openai: true,
		dedicatedSearch: true,
		enabled: true,
		owned: false,
		registered: ["web_run", "web_search", "url_context"],
		compactRegistered: false,
	};
	expect(reconcileFeatures({ ...options, search: s.availability().search }).state["web-search"]).toBe(false);
	await webSearchKeys(s.settings.argonHome).set("brave", "new-key");
	expect(reconcileFeatures({ ...options, search: s.availability().search }).state).toMatchObject({
		"codex-web-run": true,
		"web-search": true,
	});
	await s.settings.update({ webSearch: { service: "tavily" } });
	expect(s.availability()).toMatchObject({ search: false, urlContext: false });
	await webSearchKeys(s.settings.argonHome).set("tavily", "new-key");
	expect(s.availability()).toMatchObject({ search: true, urlContext: true });
	await webSearchKeys(s.settings.argonHome).set("tavily", null);
	expect(s.availability().search).toBe(false);
});

it("shares feature guards, timeout, caller cancellation and session lifetime with service requests", async () => {
	const s = await setup();
	const timeout = vi.spyOn(AbortSignal, "timeout");
	let captured: AbortSignal | null | undefined;
	fetchMock.mockImplementationOnce(async (_url, init) => {
		captured = init?.signal;
		return Response.json({ results: [] });
	});
	await s.run("web_search");
	expect(timeout).toHaveBeenCalledWith(120_000);
	expect(captured?.aborted).toBe(false);
	const caller = new AbortController();
	let callerSignal: AbortSignal | null | undefined;
	fetchMock.mockImplementationOnce(async (_url, init) => {
		callerSignal = init?.signal;
		return Response.json({ results: [] });
	});
	await s.run("web_search", undefined, vi.fn(), caller.signal);
	caller.abort();
	expect(callerSignal?.aborted).toBe(true);
	await s.handlers.get("session_shutdown")!();
	expect(captured?.aborted).toBe(true);
	await expect(s.run("web_search")).rejects.toThrow();
	const controller = new AbortController();
	controller.abort();
	await expect(s.run("web_search", undefined, vi.fn(), controller.signal)).rejects.toThrow();
	s.disable();
	await expect(s.run("web_search")).rejects.toThrow("disabled");
	expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("does not try another service when the selected service fails", async () => {
	const s = await setup();
	fetchMock.mockResolvedValueOnce(new Response("invalid test-service-key", { status: 401 }));
	await expect(s.run("web_search")).rejects.toThrow("invalid [REDACTED]");
	expect(fetchMock).toHaveBeenCalledTimes(1);
});
