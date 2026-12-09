import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { hasCodexOAuth } from "../codex-imagegen.ts";
import type { ArgonSettingsStore } from "../settings.ts";
import { webSearchKeys } from "./keys.ts";
import { createNativeBackend, nativeSearchAvailability } from "./native.ts";
import { findService } from "./services/index.ts";
import { type FetchedPages, redact, type WebSearchBackend } from "./types.ts";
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

export { nativeSearchAvailability, supportsNativeWebSearch } from "./native.ts";

type Settings = Pick<ArgonSettingsStore, "get" | "argonHome">;
const SETTINGS_HINT = "Argon Settings → General → Web Search";

export function webSearchAvailability(
	settings: Settings,
	model: ExtensionContext["model"],
	registry: ExtensionContext["modelRegistry"] | undefined,
) {
	const native = nativeSearchAvailability(settings, model, registry);
	const cfg = settings.get().webSearch;
	if (cfg?.mode === "codex") return { ...native, search: !!registry && hasCodexOAuth(registry), urlContext: false };
	if (cfg?.mode !== "service") return native;
	const service = findService(cfg.service);
	const configured = !!service && !!webSearchKeys(settings.argonHome).resolve(service.id);
	return {
		...native,
		search: configured && !!service?.capabilities.search,
		urlContext: (configured && !!service?.capabilities.fetch) || native.urlContext,
	};
}

function format(text: string, details: Record<string, unknown>) {
	const result = truncateHead(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
	return {
		content: [{ type: "text" as const, text: result.content + (result.truncated ? "\n\n[Truncated]" : "") }],
		details,
	};
}
function formatService(text: string, details: Record<string, unknown>, apiKey: string) {
	// Redact string values before serializing, so keys containing JSON escapes remain safe.
	const safeDetails = JSON.parse(
		JSON.stringify(details, (_key, value: unknown) => (typeof value === "string" ? redact(value, apiKey) : value)),
	) as Record<string, unknown>;
	return format(redact(text, apiKey), safeDetails);
}
function pagesText(result: FetchedPages): string {
	return [
		...result.pages.map((page) => `## [${page.title || page.url}](${page.url})\n\n${page.content}`),
		...(result.failed.length
			? [`## Failed URLs\n${result.failed.map((page) => `- ${page.url}: ${page.error}`).join("\n")}`]
			: []),
	].join("\n\n");
}

function serviceBackend(settings: Settings, native: WebSearchBackend): WebSearchBackend {
	const service = findService(settings.get().webSearch?.service);
	const resolved = service && webSearchKeys(settings.argonHome).resolve(service.id);
	const requireService = () => {
		if (!service) throw new Error(`Unknown or unselected web search service. Select a service in ${SETTINGS_HINT}.`);
		if (!resolved) throw new Error(`No API key configured for ${service.name}. Add one in ${SETTINGS_HINT}.`);
		return { service, apiKey: resolved.key };
	};
	return {
		async search(params, signal) {
			const { service, apiKey } = requireService();
			const results = await service.search({ query: params.query, maxResults: 8, apiKey, signal });
			let text = `# ${params.query} — ${service.name}\n\n${results.map((hit, i) => `${i + 1}. [${hit.title}](${hit.url})\n   ${hit.snippet}`).join("\n\n")}`;
			if (params.urls?.length) {
				text += service.fetch
					? `\n\n${pagesText(await service.fetch({ urls: params.urls, apiKey, signal }))}`
					: `\n\nThe supplied URLs were not read: ${service.name} does not support URL retrieval.`;
			}
			return formatService(text, { service: service.id, query: params.query, results }, apiKey);
		},
		async fetch(params, signal, onUpdate) {
			if (!service?.fetch || !resolved) return native.fetch(params, signal, onUpdate);
			const { apiKey } = requireService();
			const result = await service.fetch({ urls: params.urls, apiKey, signal });
			return formatService(pagesText(result), { service: service.id, query: params.query, ...result }, apiKey);
		},
	};
}

export function createWebSearchExtension(
	settings: Settings,
	featureEnabled: (id: string) => boolean = () => false,
): ExtensionFactory {
	return (pi) => {
		const lifetime = new AbortController();
		for (const name of ["web_search", "url_context"] as const) {
			pi.registerTool({
				name,
				label: name === "web_search" ? "Web Search" : "URL Context",
				description:
					name === "web_search"
						? "Search the web using a model's built-in search or a search service. Optionally include URLs to analyze alongside search results."
						: "Read and analyze up to 20 public URLs using a search service or model-native URL retrieval. Images and YouTube videos require Gemini.",
				parameters: name === "web_search" ? WEB_SEARCH_PARAMETERS : URL_CONTEXT_PARAMETERS,
				exposure: "direct",
				defaultActive: false,
				async execute(_id, rawParams, signal, onUpdate, ctx) {
					if (!featureEnabled("web-search")) throw new Error("Web search is disabled for this session.");
					const combined = AbortSignal.any([
						lifetime.signal,
						AbortSignal.timeout(120_000),
						...(signal ? [signal] : []),
					]);
					combined.throwIfAborted();
					const params = rawParams as WebSearchInput;
					const count = params.urls?.length ?? 0;
					onUpdate?.({
						content: [
							{
								type: "text",
								text:
									name === "url_context"
										? `Analyzing ${count} URL${count > 1 ? "s" : ""}...`
										: count
											? `Searching and analyzing ${count} URL(s)...`
											: `Searching for "${params.query}"...`,
							},
						],
						details: {},
					});
					const native = createNativeBackend(settings, ctx, pi.getThinkingLevel?.());
					const backend = settings.get().webSearch?.mode === "service" ? serviceBackend(settings, native) : native;
					return name === "web_search"
						? backend.search(params, combined, onUpdate)
						: backend.fetch(params as UrlContextInput, combined, onUpdate);
				},
			});
		}
		pi.on("session_shutdown", async () => {
			lifetime.abort();
		});
	};
}

export const createNativeWebSearchExtension = createWebSearchExtension;
