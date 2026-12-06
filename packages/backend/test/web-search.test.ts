import type { WebSearchSettings } from "@argon/shared";
import type { ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArgonSettingsStore } from "../src/settings.ts";
import { createNativeWebSearchExtension, nativeSearchAvailability } from "../src/web-search/index.ts";

const originalFetch = globalThis.fetch;
const fetchMock = vi.fn<typeof globalThis.fetch>();

beforeEach(() => {
	fetchMock.mockReset();
	globalThis.fetch = fetchMock;
});

afterEach(() => {
	globalThis.fetch = originalFetch;
});

function makeModels() {
	return {
		openai: {
			provider: "openai",
			id: "gpt-5.4",
			api: "openai-responses",
			baseUrl: "https://api.openai.com/v1",
		},
		google: {
			provider: "google",
			id: "gemini-2.5-flash",
			api: "google-generative-ai",
			baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		},
		anthropic: {
			provider: "anthropic",
			id: "claude-sonnet-4-5",
			api: "anthropic-messages",
			baseUrl: "https://api.anthropic.com",
		},
		deepseek: {
			provider: "deepseek",
			id: "deepseek-chat",
			api: "openai-completions",
			baseUrl: "https://api.deepseek.com",
		},
		xai: {
			provider: "xai",
			id: "grok-4",
			api: "openai-responses",
			baseUrl: "https://api.x.ai/v1",
		},
		codex: {
			provider: "openai-codex",
			id: "gpt-6-luna",
			api: "openai-codex-responses",
			baseUrl: "https://chatgpt.com/backend-api",
		},
		ollama: {
			provider: "ollama-cloud",
			id: "qwen3-coder",
			api: "openai-completions",
			baseUrl: "https://ollama.com",
		},
		unsupported: {
			provider: "openrouter",
			id: "some-model",
			api: "openai-completions",
			baseUrl: "https://openrouter.ai/api/v1",
		},
	} as const;
}

function setup(initialWebSearch?: WebSearchSettings) {
	const settings = new ArgonSettingsStore("/unused");
	const defaults = settings.get();
	let webSearch = initialWebSearch;
	vi.spyOn(settings, "get").mockImplementation(() => ({ ...defaults, webSearch }));

	const models = makeModels();
	const registered = new Map<string, ToolDefinition>();
	const registerTool = vi.fn((def: ToolDefinition) => {
		registered.set(def.name, def);
	});
	const on = vi.fn();
	const getThinkingLevel = vi.fn(() => "off" as const);
	let enabled = true;
	const factory = createNativeWebSearchExtension(settings, () => enabled);
	factory({ registerTool, on, getThinkingLevel } as unknown as ExtensionAPI);

	const getApiKeyAndHeaders = vi.fn(async (model: { provider: string }) => {
		if (model.provider === "google") {
			return { ok: true as const, apiKey: "google-test-key" };
		}
		if (model.provider === "openai") {
			return { ok: true as const, apiKey: "openai-test-key" };
		}
		return { ok: true as const, apiKey: `${model.provider}-key` };
	});

	let currentModel: unknown = models.openai;
	const modelRegistry = {
		find: (provider: string, id: string) => Object.values(models).find((m) => m.provider === provider && m.id === id),
		getApiKeyAndHeaders,
	};
	const ctx = {
		get model() {
			return currentModel;
		},
		modelRegistry,
		sessionManager: { getSessionId: () => "session-1" },
	} as unknown as ExtensionToolContext;

	const emit = async (eventName: string, event: unknown) => {
		for (const [name, handler] of on.mock.calls) {
			if (name === eventName) await handler(event, ctx);
		}
	};

	return {
		setFeatureEnabled: (value: boolean) => {
			enabled = value;
		},
		models,
		ctx,
		registered,
		registerTool,
		getApiKeyAndHeaders,
		tool: (name: "web_search" | "url_context") => registered.get(name)!,
		setWebSearch: (next: WebSearchSettings | undefined) => {
			webSearch = next;
		},
		start: async (model: unknown) => {
			currentModel = model;
			await emit("session_start", {});
		},
		select: async (model: unknown) => {
			currentModel = model;
			await emit("model_select", { model });
		},
		shutdown: () => emit("session_shutdown", {}),
	};
}

function sseResponse(events: unknown[]): Response {
	const body = `${events.map((payload) => `data: ${JSON.stringify(payload)}\n\n`).join("")}data: [DONE]\n\n`;
	return new Response(body, {
		status: 200,
		headers: { "Content-Type": "text/event-stream" },
	});
}

it("registers fixed direct tools regardless of model", async () => {
	const s = setup({ mode: "current" });
	expect(s.tool("web_search").defaultActive).toBe(false);
	expect(s.tool("url_context").defaultActive).toBe(false);
	await s.start(s.models.unsupported);
	expect(s.tool("web_search").exposure).toBe("direct");
	expect(s.tool("url_context").exposure).toBe("direct");

	for (const model of [s.models.openai, s.models.anthropic, s.models.deepseek, s.models.xai, s.models.codex]) {
		await s.select(model);
		expect(s.tool("web_search").exposure).toBe("direct");
		expect(s.tool("url_context").exposure).toBe("direct");
	}

	for (const model of [s.models.google, s.models.ollama]) {
		await s.select(model);
		expect(s.tool("web_search").exposure).toBe("direct");
		expect(s.tool("url_context").exposure).toBe("direct");
	}
	await s.shutdown();
});

it("supports cross-provider search in model mode (OpenAI chat -> Google search)", async () => {
	const s = setup({
		mode: "model",
		model: { provider: "google", id: "gemini-2.5-flash" },
	});
	await s.start(s.models.openai);
	expect(s.tool("web_search").exposure).toBe("direct");
	expect(s.tool("url_context").exposure).toBe("direct");

	fetchMock.mockResolvedValueOnce(
		sseResponse([
			{
				candidates: [
					{
						content: { parts: [{ text: "Argon supports cross-provider web search." }] },
						groundingMetadata: {
							webSearchQueries: ["argon web search"],
							groundingChunks: [{ web: { uri: "https://example.com/argon", title: "Argon Docs" } }],
						},
					},
				],
			},
		]),
	);

	const result = await s
		.tool("web_search")
		.execute("call-1", { query: "argon web search" }, undefined, undefined, s.ctx);
	expect(s.getApiKeyAndHeaders).toHaveBeenCalledWith(s.models.google);
	expect(s.getApiKeyAndHeaders).not.toHaveBeenCalledWith(s.models.openai);

	const [url, init] = fetchMock.mock.calls[0]!;
	expect(String(url)).toBe(
		"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
	);
	expect(((init?.headers ?? {}) as Record<string, string>)["x-goog-api-key"]).toBe("google-test-key");

	const text = (result.content[0] as { type: "text"; text: string }).text;
	expect(text).toContain("Argon supports cross-provider web search.");
	expect(text).toContain("## Sources");
	expect(text).toContain("[Argon Docs](https://example.com/argon)");
	await s.shutdown();
});

it("resolves the search model at execution and aborts in-flight fetch on session_shutdown", async () => {
	const s = setup({ mode: "current" });
	await s.start(s.models.unsupported);
	expect(s.tool("web_search").exposure).toBe("direct");

	s.setWebSearch({ mode: "model", model: { provider: "google", id: "gemini-2.5-flash" } });
	expect(s.tool("web_search").exposure).toBe("direct");
	expect(s.tool("url_context").exposure).toBe("direct");

	let capturedSignal: AbortSignal | undefined;
	fetchMock.mockImplementationOnce(async (_url, init) => {
		capturedSignal = init?.signal ?? undefined;
		return sseResponse([{ candidates: [{ content: { parts: [{ text: "ok" }] } }] }]);
	});
	await s.tool("web_search").execute("call-2", { query: "test" }, undefined, undefined, s.ctx);
	expect(capturedSignal?.aborted).toBe(false);

	await s.shutdown();
	expect(capturedSignal?.aborted).toBe(true);

	expect(s.registerTool).toHaveBeenCalledTimes(2);
});

it("rejects missing, unknown, or unsupported dedicated search models without calling fetch", async () => {
	const s = setup({ mode: "model" });
	await s.start(s.models.openai);
	expect(s.tool("web_search").exposure).toBe("direct");
	await expect(
		s.tool("web_search").execute("call-missing", { query: "q" }, undefined, undefined, s.ctx),
	).rejects.toThrow("Web Search");

	s.setWebSearch({ mode: "model", model: { provider: "google", id: "does-not-exist" } });
	await expect(
		s.tool("web_search").execute("call-unknown", { query: "q" }, undefined, undefined, s.ctx),
	).rejects.toThrow("not found");

	s.setWebSearch({ mode: "model", model: { provider: "openrouter", id: "some-model" } });
	await expect(
		s.tool("web_search").execute("call-unsupported", { query: "q" }, undefined, undefined, s.ctx),
	).rejects.toThrow("does not support native web search");
	expect(fetchMock).not.toHaveBeenCalled();
	await s.shutdown();
});

it("guards native search using applied feature state without re-registering", async () => {
	const s = setup();
	s.setFeatureEnabled(false);
	await expect(s.tool("web_search").execute("id", { query: "q" }, undefined, undefined, s.ctx)).rejects.toThrow(
		"disabled",
	);
	await expect(
		s.tool("url_context").execute("id", { query: "q", urls: ["https://example.com"] }, undefined, undefined, s.ctx),
	).rejects.toThrow("disabled");
	expect(s.registerTool).toHaveBeenCalledTimes(2);
	expect(fetchMock).not.toHaveBeenCalled();
	await s.shutdown();
});

it("reports pure native search availability, including dedicated model and URL support", () => {
	const settings = new ArgonSettingsStore("/unused");
	const models = makeModels();
	type Model = Parameters<typeof nativeSearchAvailability>[1];
	const registry = {
		find: (_provider: string, id: string) => Object.values(models).find((model) => model.id === id),
	} as Parameters<typeof nativeSearchAvailability>[2];
	for (const model of Object.values(models)) {
		const result = nativeSearchAvailability(settings, model as Model, registry);
		expect(result.search).toBe(model !== models.unsupported);
		expect(result.urlContext).toBe(model === models.google || model === models.ollama);
	}
	vi.spyOn(settings, "get").mockReturnValue({
		...settings.get(),
		webSearch: { mode: "model", model: { provider: "google", id: models.google.id } },
	});
	expect(nativeSearchAvailability(settings, models.unsupported as Model, registry)).toMatchObject({
		search: true,
		urlContext: true,
	});
});
