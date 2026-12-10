import type { AvailableToolInfo, EntryTrace, TraceToolSummary, UsageInfo } from "@argon/shared";

export type ContextCategoryKey = "system" | "builtinTools" | "extensionTools" | "mcpTools" | "history" | "new";

export interface ContextToolEntry extends TraceToolSummary {
	tokens: number;
}

export interface ContextCategory {
	key: ContextCategoryKey;
	chars: number;
	tokens: number;
	/** Tools in this group, largest first (tool categories only). */
	tools?: ContextToolEntry[];
}

export interface ContextBreakdown {
	/** Prompt tokens of the request: reported by the provider, or estimated from characters. */
	promptTokens: number;
	/** True when no provider usage was available and tokens are a chars/4 estimate. */
	estimated: boolean;
	categories: ContextCategory[];
	/** Registered tools that were not in the request (deferred, hidden, or turned off), by name. */
	notLoadedTools: AvailableToolInfo[];
}

const CHARS_PER_TOKEN = 4;

/** Prompt-side tokens of one model call: everything the model read, cached or not. */
export function promptTokensOf(usage: UsageInfo | undefined): number | undefined {
	if (!usage) return undefined;
	const total = usage.input + usage.cacheRead + usage.cacheWrite;
	return total > 0 ? total : undefined;
}

export function toolGroupOf(
	name: string,
	registry: ReadonlyMap<string, AvailableToolInfo>,
): "builtinTools" | "extensionTools" | "mcpTools" {
	const info = registry.get(name);
	if (info?.source === "mcp" || info?.namespace?.startsWith("mcp__") || name.startsWith("mcp__")) return "mcpTools";
	if (info?.source === "builtin") return "builtinTools";
	return "extensionTools";
}

/**
 * Split a request's prompt into Claude-Code-style categories. Providers only report a total, so each
 * category's tokens are its share of the request's characters scaled to that total.
 */
export function buildContextBreakdown(
	trace: EntryTrace,
	usage: UsageInfo | undefined,
	availableTools: readonly AvailableToolInfo[],
): ContextBreakdown {
	const registry = new Map(availableTools.map((tool) => [tool.name, tool]));
	const totalChars = trace.breakdown.totalChars;
	const reported = promptTokensOf(usage ?? trace.usage);
	const estimated = reported === undefined || totalChars <= 0;
	const promptTokens = estimated ? Math.round(totalChars / CHARS_PER_TOKEN) : reported;
	const scale = totalChars > 0 ? promptTokens / totalChars : 0;
	const toTokens = (chars: number) => Math.round(chars * scale);

	const groups: Record<"builtinTools" | "extensionTools" | "mcpTools", ContextToolEntry[]> = {
		builtinTools: [],
		extensionTools: [],
		mcpTools: [],
	};
	for (const tool of trace.tools) {
		groups[toolGroupOf(tool.name, registry)].push({ ...tool, tokens: toTokens(tool.schemaChars) });
	}
	const toolCategory = (key: keyof typeof groups): ContextCategory => {
		const tools = groups[key].sort((a, b) => b.schemaChars - a.schemaChars);
		const chars = tools.reduce((sum, tool) => sum + tool.schemaChars, 0);
		return { key, chars, tokens: toTokens(chars), tools };
	};

	const sent = new Set(trace.tools.map((tool) => tool.name));
	const notLoadedTools = availableTools.filter((tool) => !sent.has(tool.name));

	return {
		promptTokens,
		estimated,
		categories: [
			{ key: "system", chars: trace.breakdown.systemChars, tokens: toTokens(trace.breakdown.systemChars) },
			toolCategory("builtinTools"),
			toolCategory("extensionTools"),
			toolCategory("mcpTools"),
			{ key: "history", chars: trace.breakdown.historyChars, tokens: toTokens(trace.breakdown.historyChars) },
			{ key: "new", chars: trace.breakdown.newMessagesChars, tokens: toTokens(trace.breakdown.newMessagesChars) },
		],
		notLoadedTools,
	};
}
