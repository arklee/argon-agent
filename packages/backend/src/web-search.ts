import type { ModelRef } from "@argon/shared";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import {
	callApiStream,
	callOllamaUrlContext,
	formatUrlContextResult,
	formatWebSearchResult,
	getConfig,
	getProviderKind,
} from "../vendor/web-search/entry.js";
import type { ArgonSettingsStore } from "./settings.ts";

type Settings = Pick<ArgonSettingsStore, "get">;
const extensions = new WeakMap<Settings, { factory: ExtensionFactory; apply: Set<() => void> }>();

const WEB_SEARCH_TIMEOUT_MS = 120_000;
const YOUTUBE_REGEX =
	/^(?:https?:\/\/)?(?:www\.)?(?:youtube\.com\/(?:watch\?v=|embed\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/;

export const WEB_SEARCH_PARAMETERS = Type.Object({
	query: Type.String({ description: "The search query or question to answer" }),
	urls: Type.Optional(
		Type.Array(Type.String(), {
			description: "Additional URLs to analyze along with search (up to 20)",
			maxItems: 20,
		}),
	),
});
export type WebSearchInput = Static<typeof WEB_SEARCH_PARAMETERS>;

export const URL_CONTEXT_PARAMETERS = Type.Object({
	query: Type.String({ description: "Question or task to perform on the URLs" }),
	urls: Type.Array(Type.String(), {
		description: "Public URLs to analyze (web pages, documents, images, YouTube videos, etc).",
		minItems: 1,
		maxItems: 20,
	}),
});
export type UrlContextInput = Static<typeof URL_CONTEXT_PARAMETERS>;

/** Whether `web_search` can run on this model (its provider has a native search tool Argon speaks). */
export function supportsNativeWebSearch(model: Model<Api>): boolean {
	return getProviderKind(model) !== "unsupported";
}

type SearchModelResolution =
	| { model: Model<Api>; reason?: undefined }
	| { model: undefined; reason: "missing_configured_model" | "no_current_model" }
	| { model: undefined; reason: "configured_model_not_found"; configured: ModelRef };

function resolveSearchModel(
	settings: Settings,
	currentModel: ExtensionContext["model"],
	registry: Pick<ExtensionContext["modelRegistry"], "find"> | undefined,
): SearchModelResolution {
	const cfg = settings.get().webSearch;
	if (cfg?.mode === "model") {
		if (!cfg.model) return { model: undefined, reason: "missing_configured_model" };
		const found = registry?.find(cfg.model.provider, cfg.model.id);
		if (!found) return { model: undefined, reason: "configured_model_not_found", configured: cfg.model };
		return { model: found };
	}
	if (!currentModel) return { model: undefined, reason: "no_current_model" };
	return { model: currentModel };
}

function unsupportedModelMessage(
	resolution: SearchModelResolution,
	targetKind: string,
	mode: "web_search" | "url_context",
): string {
	const action = mode === "url_context" ? "URL context" : "Web search";
	if (resolution.reason === "missing_configured_model") {
		return `${action} is configured to use a dedicated search model, but none is selected in Argon Settings → General → Web Search.`;
	}
	if (resolution.reason === "configured_model_not_found") {
		return `Configured web search model ${resolution.configured.provider}/${resolution.configured.id} was not found. Update it in Argon Settings → General → Web Search.`;
	}
	if (!resolution.model) {
		return `No active model selected for ${action.toLowerCase()}. Select a model or configure a dedicated search model in Argon Settings → General → Web Search.`;
	}
	const label = `${resolution.model.provider}/${resolution.model.id} (${resolution.model.api})`;
	if (targetKind === "unsupported") {
		return `Model ${label} does not support native web search. Switch models or choose a supported search model in Argon Settings → General → Web Search.`;
	}
	return `Model ${label} does not support ${action.toLowerCase()} (requires Google Gemini or Ollama Cloud).`;
}

function buildGoogleUrlContextContents(model: Model<Api>, query: string, urls: string[]): unknown[] {
	if (model.api === "google-generative-ai") {
		const youtubeUrls: string[] = [];
		const otherUrls: string[] = [];
		for (const url of urls) {
			if (YOUTUBE_REGEX.test(url)) youtubeUrls.push(url);
			else otherUrls.push(url);
		}
		if (youtubeUrls.length > 0) {
			const parts: unknown[] = youtubeUrls.map((url) => ({
				file_data: { file_uri: url, mime_type: "video/mp4" },
			}));
			const prompt = otherUrls.length > 0 ? `${query}\n\nURLs:\n${otherUrls.join("\n")}` : query;
			parts.push({ text: prompt });
			return [{ role: "user", parts }];
		}
	}
	return [{ role: "user", parts: [{ text: `${query}\n\nURLs:\n${urls.join("\n")}` }] }];
}

export function createNativeWebSearchExtension(settings: Settings): ExtensionFactory {
	const existing = extensions.get(settings);
	if (existing) return existing.factory;
	const apply = new Set<() => void>();

	const factory: ExtensionFactory = (pi) => {
		const lifetime = new AbortController();
		let currentModel: ExtensionContext["model"];
		let registry: ExtensionContext["modelRegistry"] | undefined;

		const combineSignal = (signal: AbortSignal | undefined): AbortSignal => {
			const combined = AbortSignal.any([
				lifetime.signal,
				AbortSignal.timeout(WEB_SEARCH_TIMEOUT_MS),
				...(signal ? [signal] : []),
			]);
			combined.throwIfAborted();
			return combined;
		};

		const refresh = () => {
			const resolution = resolveSearchModel(settings, currentModel, registry);
			const kind = resolution.model ? getProviderKind(resolution.model) : "unsupported";
			const searchExposed = kind !== "unsupported";
			const urlContextExposed = kind === "google" || kind === "ollama";

			pi.registerTool({
				name: "web_search",
				label: "Web Search",
				description:
					"Search the web using a supported provider (Google Gemini, xAI Grok, OpenAI, Anthropic, DeepSeek, Ollama Cloud, or OpenCode Zen/Go). Optionally include URLs to analyze alongside search results.",
				parameters: WEB_SEARCH_PARAMETERS,
				exposure: searchExposed ? "direct" : "hidden",
				async execute(_id, rawParams, signal, onUpdate, ctx) {
					const params = rawParams as WebSearchInput;
					const resolved = resolveSearchModel(settings, ctx.model, ctx.modelRegistry);
					const target = resolved.model;
					const targetKind = target ? getProviderKind(target) : "unsupported";
					if (!target || targetKind === "unsupported") {
						throw new Error(unsupportedModelMessage(resolved, targetKind, "web_search"));
					}

					const combined = combineSignal(signal);
					const urls = params.urls?.length ? params.urls : undefined;
					onUpdate?.({
						content: [
							{
								type: "text",
								text: urls ? `Searching and analyzing ${urls.length} URL(s)...` : `Searching for "${params.query}"...`,
							},
						],
						details: {},
					});

					const config = getConfig(target);
					const prompt =
						urls && config.kind !== "ollama"
							? `${params.query}\n\nAlso analyze these URLs:\n${urls.join("\n")}`
							: params.query;
					const tools =
						config.kind === "google"
							? urls && config.urlContextTool
								? [{ [config.searchTool!]: {} }, { [config.urlContextTool]: {} }]
								: [{ [config.searchTool!]: {} }]
							: undefined;

					const result = await callApiStream(
						ctx,
						target,
						{
							contents: [{ role: "user", parts: [{ text: prompt }] }],
							...(tools ? { tools } : {}),
						},
						onUpdate,
						combined,
						pi.getThinkingLevel?.(),
						urls,
					);
					return formatWebSearchResult(result, { modelId: target.id });
				},
			});

			pi.registerTool({
				name: "url_context",
				label: "URL Context",
				description:
					"Analyze the content of up to 20 public URLs using provider-native URL retrieval (Gemini URL Context or Ollama web fetch). Supports web pages and documents; images and YouTube videos need Gemini.",
				parameters: URL_CONTEXT_PARAMETERS,
				exposure: urlContextExposed ? "direct" : "hidden",
				async execute(_id, rawParams, signal, onUpdate, ctx) {
					const params = rawParams as UrlContextInput;
					const resolved = resolveSearchModel(settings, ctx.model, ctx.modelRegistry);
					const target = resolved.model;
					const targetKind = target ? getProviderKind(target) : "unsupported";
					if (!target || (targetKind !== "google" && targetKind !== "ollama")) {
						throw new Error(unsupportedModelMessage(resolved, targetKind, "url_context"));
					}

					const combined = combineSignal(signal);
					const count = params.urls.length;
					onUpdate?.({
						content: [{ type: "text", text: `Analyzing ${count} URL${count > 1 ? "s" : ""}...` }],
						details: {},
					});

					const config = getConfig(target);
					if (config.kind === "ollama") {
						const result = await callOllamaUrlContext(ctx, target, params.query, params.urls, combined);
						return formatUrlContextResult(result, { modelId: target.id });
					}

					const contents = buildGoogleUrlContextContents(target, params.query, params.urls);
					const tools = config.urlContextTool ? [{ [config.urlContextTool]: {} }] : undefined;
					const result = await callApiStream(
						ctx,
						target,
						{
							contents,
							...(tools ? { tools } : {}),
						},
						onUpdate,
						combined,
					);
					return formatUrlContextResult(result, { modelId: target.id });
				},
			});
		};

		pi.on("session_start", async (_event, ctx) => {
			currentModel = ctx.model;
			registry = ctx.modelRegistry;
			refresh();
		});
		pi.on("model_select", async (event, ctx) => {
			currentModel = event.model;
			registry = ctx.modelRegistry;
			refresh();
		});
		refresh();
		apply.add(refresh);
		pi.on("session_shutdown", async () => {
			lifetime.abort();
			apply.delete(refresh);
		});
	};

	extensions.set(settings, { factory, apply });
	return factory;
}

export function refreshNativeWebSearchExposure(settings: Settings): void {
	for (const refresh of extensions.get(settings)?.apply ?? []) refresh();
}
