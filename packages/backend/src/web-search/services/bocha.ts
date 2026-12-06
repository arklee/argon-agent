import { requestJson, toHit, type WebSearchService } from "../types.ts";

export const bocha: WebSearchService = {
	id: "bocha",
	name: "Bocha",
	envVar: "BOCHA_API_KEY",
	signupUrl: "https://open.bochaai.com/",
	capabilities: { search: true, fetch: false },
	async search({ query, maxResults, apiKey, signal }) {
		const data = await requestJson<{
			code?: number;
			msg?: string;
			data?: {
				webPages?: { value?: { name?: string; title?: string; url?: string; summary?: string; snippet?: string }[] };
			};
		}>(
			"https://api.bochaai.com/v1/web-search",
			{
				method: "POST",
				headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
				body: JSON.stringify({ query, count: maxResults, summary: true }),
				signal,
			},
			apiKey,
			(body) => {
				if (body.code !== undefined && body.code !== 200) throw new Error(body.msg || `Bocha error ${body.code}`);
			},
		);
		return (data.data?.webPages?.value ?? []).flatMap((hit) =>
			toHit(hit.name || hit.title, hit.url, hit.summary || hit.snippet),
		);
	},
};
