import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import {
	createImagegenExtension,
	generateImageWithFallback,
	generateOpenAiImageRequest,
	imagegenAvailable,
} from "../src/codex-imagegen.ts";
import { ArgonSettingsStore } from "../src/settings.ts";
import { webSearchAvailability } from "../src/web-search/index.ts";
import type { ImageAuthRegistry } from "../vendor/codex-imagegen/src/image-client.ts";

function fakeCodexJwt(accountId = "acct_123"): string {
	const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: accountId } }),
	).toString("base64url");
	return `${header}.${payload}.sig`;
}

function makeRegistry(opts: {
	codex?: boolean;
	openai?: boolean;
	openaiProviderBaseUrl?: string;
	openaiAuthBaseUrl?: string;
	openaiApiKey?: string;
}): ImageAuthRegistry {
	const codexModel = {
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
	};
	return {
		getAll: () => (opts.codex ? [codexModel] : []) as ReturnType<ImageAuthRegistry["getAll"]>,
		getProvider: (id: string) => {
			if (id === "openai-codex" && opts.codex) {
				return {
					id: "openai-codex",
					baseUrl: "https://chatgpt.com/backend-api",
					auth: { oauth: {} },
				} as ReturnType<ImageAuthRegistry["getProvider"]>;
			}
			if (id === "openai" && opts.openai) {
				return {
					id: "openai",
					baseUrl: opts.openaiProviderBaseUrl ?? "https://api.openai.com/v1",
					auth: {},
				} as ReturnType<ImageAuthRegistry["getProvider"]>;
			}
			return undefined;
		},
		isUsingOAuth: (model) => model.provider === "openai-codex" && Boolean(opts.codex),
		getProviderAuthStatus: (id: string) => {
			if (id === "openai-codex" && opts.codex) return { configured: true, source: "stored" };
			if (id === "openai" && opts.openai) return { configured: true, source: "stored" };
			return { configured: false };
		},
		getProviderAuth: async (id: string) => {
			if (id === "openai-codex" && opts.codex) {
				return {
					auth: { apiKey: fakeCodexJwt(), baseUrl: "https://chatgpt.com/backend-api" },
				} as Awaited<ReturnType<ImageAuthRegistry["getProviderAuth"]>>;
			}
			if (id === "openai" && opts.openai) {
				return {
					auth: {
						apiKey: opts.openaiApiKey ?? "sk-test-key",
						...(opts.openaiAuthBaseUrl ? { baseUrl: opts.openaiAuthBaseUrl } : {}),
					},
				} as Awaited<ReturnType<ImageAuthRegistry["getProviderAuth"]>>;
			}
			return undefined;
		},
	};
}

function jsonImageResponse(b64 = "AQID", headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify({ data: [{ b64_json: b64 }] }), {
		status: 200,
		headers: { "content-type": "application/json", ...headers },
	});
}

it("registers inactive with fixed exposure and guards using the session getter", async () => {
	let enabled = true;
	const registerTool = vi.fn();
	const registerCommand = vi.fn();
	const on = vi.fn();
	await createImagegenExtension(
		new ArgonSettingsStore("/unused"),
		() => enabled,
	)({ registerTool, registerCommand, on, registerMessageRenderer: vi.fn() } as unknown as ExtensionAPI);
	expect(registerCommand).not.toHaveBeenCalled();
	const ctx = { sessionManager: {}, hasUI: false };
	await on.mock.calls.find(([event]) => event === "session_start")?.[1]({}, ctx);
	expect(registerTool).toHaveBeenCalledTimes(1);
	await on.mock.calls.find(([event]) => event === "session_shutdown")?.[1]({}, ctx);
	const tool = registerTool.mock.lastCall?.[0];
	expect(tool).toMatchObject({ name: "codex_imagegen", exposure: "direct", defaultActive: false });
	enabled = false;
	await expect(tool.execute("id", {}, undefined, undefined, {})).rejects.toThrow("disabled");
	expect(registerTool).toHaveBeenCalledTimes(1);
});

it("generates images with an OpenAI API key via /images/generations", async () => {
	const fetchMock = vi.fn(async () => jsonImageResponse("AQID", { "x-request-id": "req_123" }));
	const registry = makeRegistry({ openai: true, openaiApiKey: "sk-openai-123" });
	const result = await generateImageWithFallback(
		registry,
		{ prompt: "A red panda", transparentBackground: true },
		{ signal: new AbortController().signal, fetch: fetchMock as unknown as typeof fetch },
	);

	expect(result).toEqual({ base64: "AQID", requestId: "req_123" });
	expect(fetchMock).toHaveBeenCalledTimes(1);
	const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
	expect(url).toBe("https://api.openai.com/v1/images/generations");
	expect(init.headers).toMatchObject({
		"Content-Type": "application/json",
		Authorization: "Bearer sk-openai-123",
	});
	expect(JSON.parse(String(init.body))).toEqual({
		prompt: "A red panda",
		background: "transparent",
		model: "gpt-image-2",
		quality: "auto",
		size: "auto",
	});
});

it("uses custom OpenAI baseUrl when configured", async () => {
	const fetchMock = vi.fn(async () => jsonImageResponse("AQID"));
	const registry = makeRegistry({ openai: true, openaiProviderBaseUrl: "https://proxy.example.com/v1/" });
	await generateOpenAiImageRequest(
		registry,
		{ prompt: "A mountain", transparentBackground: false },
		{ signal: new AbortController().signal, fetch: fetchMock as unknown as typeof fetch },
	);

	const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
	expect(url).toBe("https://proxy.example.com/v1/images/generations");
	expect(JSON.parse(String(init.body))).toMatchObject({ background: "opaque" });
});

it("prefers openai-codex by default and openai when preferProvider is openai", async () => {
	const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => jsonImageResponse("AQID"));
	const registry = makeRegistry({ codex: true, openai: true });

	await generateImageWithFallback(
		registry,
		{ prompt: "Default route", transparentBackground: false },
		{ signal: new AbortController().signal, fetch: fetchMock as unknown as typeof fetch },
	);
	expect(fetchMock.mock.calls[0]?.[0]).toBe("https://chatgpt.com/backend-api/codex/images/generations");

	await generateImageWithFallback(
		registry,
		{ prompt: "OpenAI route", transparentBackground: false },
		{
			signal: new AbortController().signal,
			fetch: fetchMock as unknown as typeof fetch,
			preferProvider: "openai",
		},
	);
	expect(fetchMock.mock.calls[1]?.[0]).toBe("https://api.openai.com/v1/images/generations");
});

it("throws a clear error when neither openai-codex nor openai is configured", async () => {
	const registry = makeRegistry({});
	await expect(
		generateImageWithFallback(
			registry,
			{ prompt: "A cat", transparentBackground: false },
			{ signal: new AbortController().signal },
		),
	).rejects.toThrow("openai-codex");
	await expect(
		generateImageWithFallback(
			registry,
			{ prompt: "A cat", transparentBackground: false },
			{ signal: new AbortController().signal },
		),
	).rejects.toThrow("openai");
});

it("reports a clear error on HTTP 401 from OpenAI", async () => {
	const fetchMock = vi.fn(async () => new Response("unauthorized", { status: 401 }));
	const registry = makeRegistry({ openai: true });
	await expect(
		generateOpenAiImageRequest(
			registry,
			{ prompt: "A cat", transparentBackground: false },
			{ signal: new AbortController().signal, fetch: fetchMock as unknown as typeof fetch },
		),
	).rejects.toThrow("OpenAI image authentication was rejected (401)");
});

it("respects explicit provider and model settings", async () => {
	const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => jsonImageResponse("AQID"));
	const both = makeRegistry({ codex: true, openai: true });

	await generateImageWithFallback(
		both,
		{ prompt: "Force OpenAI", transparentBackground: false },
		{
			signal: new AbortController().signal,
			fetch: fetchMock as unknown as typeof fetch,
			provider: "openai",
			model: "gpt-image-1.5",
		},
	);
	expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.openai.com/v1/images/generations");
	expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toMatchObject({ model: "gpt-image-1.5" });

	await generateImageWithFallback(
		both,
		{ prompt: "Force Codex", transparentBackground: false },
		{
			signal: new AbortController().signal,
			fetch: fetchMock as unknown as typeof fetch,
			preferProvider: "openai",
			provider: "openai-codex",
		},
	);
	expect(fetchMock.mock.calls[1]?.[0]).toBe("https://chatgpt.com/backend-api/codex/images/generations");

	await expect(
		generateImageWithFallback(
			makeRegistry({ openai: true }),
			{ prompt: "No Codex", transparentBackground: false },
			{ signal: new AbortController().signal, provider: "openai-codex" },
		),
	).rejects.toThrow("Codex OAuth (openai-codex) is not configured");
});

it("checks image provider credentials independent of the session model", () => {
	const settings = new ArgonSettingsStore("/unused");
	expect(imagegenAvailable(settings, makeRegistry({ codex: true }))).toBe(true);
	expect(imagegenAvailable(settings, makeRegistry({}))).toBe(false);
	vi.spyOn(settings, "get").mockReturnValue({ ...settings.get(), imageGen: { provider: "openai" } });
	expect(imagegenAvailable(settings, makeRegistry({ codex: true }))).toBe(false);
	expect(imagegenAvailable(settings, makeRegistry({ openai: true }))).toBe(true);
	vi.restoreAllMocks();
});

it("makes Codex web search available only with OAuth and never offers URL context", () => {
	const settings = new ArgonSettingsStore("/unused");
	vi.spyOn(settings, "get").mockReturnValue({ ...settings.get(), webSearch: { mode: "codex" } });
	const model = { provider: "anthropic", id: "test", api: "anthropic-messages" } as Parameters<
		typeof webSearchAvailability
	>[1];
	for (const codex of [true, false]) {
		const registry = makeRegistry({ codex }) as unknown as Parameters<typeof webSearchAvailability>[2];
		expect(webSearchAvailability(settings, model, registry)).toMatchObject({ search: codex, urlContext: false });
	}
	vi.restoreAllMocks();
});
