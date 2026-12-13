import type { VmToolBinding } from "../types.ts";

function terms(value: string) {
	return (
		value
			.replace(/([a-z])([A-Z])/g, "$1 $2")
			.toLowerCase()
			.match(/[\p{L}\p{N}]+/gu) ?? []
	);
}

// pi's top-level tool_search activates matches for subsequent prompts. Keep this
// lookup read-only and rank the actual JS names (including the MCP server).
export function searchTools(bindings: readonly VmToolBinding[], args: unknown) {
	const { query, limit = 8 } = (args ?? {}) as { query?: unknown; limit?: unknown };
	if (typeof query !== "string" || typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0)
		throw new Error("Expected a string query and a non-negative integer limit");
	const frequencies = new Map(terms(query).map((term) => [term, 0]));
	if (!frequencies.size || !limit) return { tools: [] };
	const docs = bindings.map(({ exposed: name, description = "", signature }) => {
		const words = terms(`${name} ${description}`);
		const counts = new Map<string, number>();
		for (const word of words) {
			if (!frequencies.has(word)) continue;
			counts.set(word, (counts.get(word) ?? 0) + 1);
		}
		for (const term of counts.keys()) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
		return { tool: { name, description, signature }, counts, length: words.length };
	});
	const avg = docs.reduce((n, d) => n + d.length, 0) / docs.length || 1;
	// Okapi BM25 with k1 = 1.2 and b = 0.75.
	const ranked = docs
		.filter((d) => d.counts.size)
		.map(({ tool, counts, length }) => {
			let score = 0;
			for (const [word, tf] of counts) {
				const df = frequencies.get(word) ?? 0;
				score +=
					(Math.log1p((docs.length - df + 0.5) / (df + 0.5)) * tf * 2.2) / (tf + 1.2 * (0.25 + (0.75 * length) / avg));
			}
			return { tool, score };
		});
	return {
		tools: ranked
			.sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name))
			.slice(0, limit)
			.map((r) => r.tool),
	};
}
