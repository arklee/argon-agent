import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import type { UrlContextInput, WebSearchInput } from "./index.ts";

export interface SearchHit {
	title: string;
	url: string;
	snippet: string;
}
export interface FetchedPages {
	pages: { url: string; title?: string; content: string }[];
	failed: { url: string; error: string }[];
}
export interface WebSearchService {
	id: string;
	name: string;
	signupUrl?: string;
	envVar: string;
	capabilities: { search: boolean; fetch: boolean };
	search(q: { query: string; maxResults: number; apiKey: string; signal: AbortSignal }): Promise<SearchHit[]>;
	fetch?(q: { urls: string[]; apiKey: string; signal: AbortSignal }): Promise<FetchedPages>;
}

/** Both native models and services implement this tool-facing contract. */
export interface WebSearchBackend {
	search(
		params: WebSearchInput,
		signal: AbortSignal,
		onUpdate?: AgentToolUpdateCallback,
	): Promise<AgentToolResult<unknown>>;
	fetch(
		params: UrlContextInput,
		signal: AbortSignal,
		onUpdate?: AgentToolUpdateCallback,
	): Promise<AgentToolResult<unknown>>;
}

export function toHit(title: unknown, url: unknown, snippet: unknown): SearchHit[] {
	if (typeof url !== "string") return [];
	try {
		if (!["http:", "https:"].includes(new URL(url).protocol)) return [];
	} catch {
		return [];
	}
	return [
		{
			title: typeof title === "string" && title.trim() ? title.trim() : url,
			url,
			snippet: typeof snippet === "string" ? snippet.replace(/\s+/g, " ").trim() : "",
		},
	];
}

export function redact(message: string, apiKey: string): string {
	let safe = message;
	for (const secret of new Set([apiKey, encodeURIComponent(apiKey), JSON.stringify(apiKey).slice(1, -1)])) {
		if (secret) safe = safe.split(secret).join("[REDACTED]");
	}
	return safe;
}

/** Covers transport failures, HTTP bodies, JSON parsing, and provider envelope errors. */
export async function requestJson<T>(
	url: string,
	init: RequestInit,
	apiKey: string,
	validate?: (data: T) => void,
): Promise<T> {
	try {
		const response = await fetch(url, init);
		if (!response.ok) throw new Error(`Search service HTTP ${response.status}: ${await response.text()}`);
		const data = (await response.json()) as T;
		validate?.(data);
		return data;
	} catch (error) {
		throw new Error(redact(error instanceof Error ? error.message : String(error), apiKey));
	}
}
