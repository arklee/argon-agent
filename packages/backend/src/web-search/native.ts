import type { ModelRef } from "@argon/shared";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	callApiStream,
	callOllamaUrlContext,
	formatUrlContextResult,
	formatWebSearchResult,
	getConfig,
	getProviderKind,
} from "../../vendor/web-search/entry.js";
import type { ArgonSettingsStore } from "../settings.ts";

import type { WebSearchBackend } from "./types.ts";

export type Settings = Pick<ArgonSettingsStore, "get">;

const YOUTUBE_REGEX =
	/^(?:https?:\/\/)?(?:www\.)?(?:youtube\.com\/(?:watch\?v=|embed\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/;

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

export function nativeSearchAvailability(
	settings: Settings,
	model: ExtensionContext["model"],
	registry: Pick<ExtensionContext["modelRegistry"], "find"> | undefined,
) {
	const resolution = resolveSearchModel(settings, model, registry);
	const kind = resolution.model ? getProviderKind(resolution.model) : "unsupported";
	return { search: kind !== "unsupported", urlContext: kind === "google" || kind === "ollama", resolution, kind };
}

export function createNativeBackend(
	settings: Settings,
	ctx: ExtensionContext,
	thinkingLevel: ReturnType<ExtensionAPI["getThinkingLevel"]>,
): WebSearchBackend {
	const availability = nativeSearchAvailability(settings, ctx.model, ctx.modelRegistry);
	const requireTarget = (mode: "web_search" | "url_context") => {
		const target = availability.resolution.model;
		if (!target || !(mode === "web_search" ? availability.search : availability.urlContext)) {
			throw new Error(unsupportedModelMessage(availability.resolution, availability.kind, mode));
		}
		return target;
	};
	return {
		async search(params, signal, onUpdate) {
			const target = requireTarget("web_search");
			const urls = params.urls?.length ? params.urls : undefined;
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
				signal,
				thinkingLevel,
				urls,
			);
			return formatWebSearchResult(result, { modelId: target.id });
		},
		async fetch(params, signal, onUpdate) {
			const target = requireTarget("url_context");
			const config = getConfig(target);
			if (config.kind === "ollama") {
				const result = await callOllamaUrlContext(ctx, target, params.query, params.urls, signal);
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
				signal,
			);
			return formatUrlContextResult(result, { modelId: target.id });
		},
	};
}
