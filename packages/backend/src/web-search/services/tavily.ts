import { redact, requestJson, toHit, type WebSearchService } from "../types.ts";

export const tavily: WebSearchService = {
	id: "tavily",
	name: "Tavily",
	envVar: "TAVILY_API_KEY",
	signupUrl: "https://app.tavily.com/",
	capabilities: { search: true, fetch: true },
	async search({ query, maxResults, apiKey, signal }) {
		const data = await requestJson<{ results?: { title?: string; url?: string; content?: string }[] }>(
			"https://api.tavily.com/search",
			{
				method: "POST",
				headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
				body: JSON.stringify({ query, max_results: maxResults }),
				signal,
			},
			apiKey,
		);
		return (data.results ?? []).flatMap((hit) => toHit(hit.title, hit.url, hit.content));
	},
	async fetch({ urls, apiKey, signal }) {
		const data = await requestJson<{
			results?: { url: string; raw_content: string }[];
			failed_results?: { url: string; error: string }[];
		}>(
			"https://api.tavily.com/extract",
			{
				method: "POST",
				headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
				body: JSON.stringify({ urls }),
				signal,
			},
			apiKey,
		);
		return {
			pages: (data.results ?? []).map((page) => ({
				url: page.url,
				content: typeof page.raw_content === "string" ? page.raw_content : "",
			})),
			failed: (data.failed_results ?? []).map((failure) => ({
				url: failure.url,
				error: redact(failure.error, apiKey),
			})),
		};
	},
};
