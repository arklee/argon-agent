import { requestJson, toHit, type WebSearchService } from "../types.ts";

export const brave: WebSearchService = {
	id: "brave",
	name: "Brave",
	envVar: "BRAVE_API_KEY",
	signupUrl: "https://brave.com/search/api/",
	capabilities: { search: true, fetch: false },
	async search({ query, maxResults, apiKey, signal }) {
		const url = new URL("https://api.search.brave.com/res/v1/web/search");
		url.searchParams.set("q", query);
		url.searchParams.set("count", String(maxResults));
		const data = await requestJson<{ web?: { results?: { title?: string; url?: string; description?: string }[] } }>(
			url.href,
			{
				headers: { "X-Subscription-Token": apiKey, Accept: "application/json" },
				signal,
			},
			apiKey,
		);
		return (data.web?.results ?? []).flatMap((hit) => toHit(hit.title, hit.url, hit.description));
	},
};
