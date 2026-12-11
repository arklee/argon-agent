import { basename } from "node:path";
import type {
	ContextBreakdownCategory,
	ContextBreakdownCategoryKey,
	ContextBreakdownItem,
	ContextBreakdownSnapshot,
} from "@argon/shared";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";

const FOLDED_TOOL_MODES = new Set(["codemode_only", "codex_vm", "ptc"]);

export interface BreakdownToolInput {
	name: string;
	description?: string;
	parameters?: unknown;
	namespace?: string;
	source?: string;
	exposure?: string;
}

export interface ContextBreakdownInput {
	sessionId: string;
	contextUsage?: {
		tokens: number | null;
		contextWindow: number;
		percent: number | null;
	};
	systemPrompt: string;
	agentsFiles: ReadonlyArray<{ path: string; content: string }>;
	skills: ReadonlyArray<{ name: string; description?: string; filePath?: string }>;
	allTools: readonly BreakdownToolInput[];
	activeToolNames: readonly string[];
	branchEntries: readonly SessionEntry[];
	compactionSettings: {
		enabled: boolean;
		reserveTokens: number;
		keepRecentTokens: number;
	};
	mode: {
		id: string;
		label: string;
	};
}

/**
 * Lightweight heuristic token estimator (~1.5 CJK chars/token, ~4 ASCII/other chars/token).
 */
export function estimateTextTokens(text: string): number {
	if (!text) return 0;
	let cjk = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (
			(code >= 0x4e00 && code <= 0x9fff) ||
			(code >= 0x3400 && code <= 0x4dbf) ||
			(code >= 0x3040 && code <= 0x30ff) ||
			(code >= 0xac00 && code <= 0xd7af)
		) {
			cjk += 1;
		}
	}
	const other = text.length - cjk;
	return Math.max(1, Math.ceil(cjk / 1.5 + other / 4));
}

function estimateJsonTokens(value: unknown): number {
	if (value === undefined || value === null) return 0;
	try {
		return estimateTextTokens(JSON.stringify(value));
	} catch {
		return 0;
	}
}

function estimateContentTokens(content: unknown): number {
	if (typeof content === "string") return estimateTextTokens(content);
	if (!Array.isArray(content)) return estimateJsonTokens(content);
	let total = 0;
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const block = part as Record<string, unknown>;
		if (block.type === "text" && typeof block.text === "string") {
			total += estimateTextTokens(block.text);
		} else if (block.type === "thinking" && typeof block.thinking === "string") {
			total += estimateTextTokens(block.thinking);
		} else if (block.type === "toolCall") {
			const name = typeof block.name === "string" ? block.name : "";
			total += estimateTextTokens(name) + estimateJsonTokens(block.arguments) + 12;
		} else if (block.type === "image") {
			total += 1000;
		} else {
			total += estimateJsonTokens(block);
		}
	}
	return total;
}

function estimateEntryTokens(entry: SessionEntry): number {
	switch (entry.type) {
		case "message": {
			const msg = entry.message as unknown as Record<string, unknown> | undefined;
			if (!msg) return 0;
			return estimateContentTokens(msg.content) + 8;
		}
		case "compaction":
			return estimateTextTokens(entry.summary ?? "") + 16;
		case "branch_summary":
			return estimateTextTokens(entry.summary ?? "") + 16;
		case "custom_message":
			return estimateContentTokens(entry.content) + 8;
		default:
			return 0;
	}
}

function percentOf(tokens: number, contextWindow: number): number | null {
	if (contextWindow <= 0) return null;
	return Math.round((tokens / contextWindow) * 1000) / 10;
}

function contextEntriesOf(entries: readonly SessionEntry[], compactionIdx: number): readonly SessionEntry[] {
	const compaction = entries[compactionIdx];
	if (compaction?.type !== "compaction") return entries;
	const result: SessionEntry[] = [compaction];
	let foundFirstKept = false;
	for (let i = 0; i < compactionIdx; i++) {
		const entry = entries[i];
		if (!entry) continue;
		if (entry.id === compaction.firstKeptEntryId) foundFirstKept = true;
		if (!foundFirstKept) continue;
		if (entry.type === "message" && (entry.message as { role?: string }).role === "system") continue;
		result.push(entry);
	}
	result.push(...entries.slice(compactionIdx + 1));
	return result;
}

function isMcpTool(tool: BreakdownToolInput): boolean {
	return Boolean(tool.namespace?.startsWith("mcp__") || tool.source === "mcp");
}

/**
 * Build a normalized context composition & autocompact headroom snapshot from live pi session data.
 */
export function buildContextBreakdown(input: ContextBreakdownInput): ContextBreakdownSnapshot {
	const contextWindow = Math.max(0, input.contextUsage?.contextWindow ?? 0);
	const totalTokens = input.contextUsage?.tokens ?? null;
	const percent =
		input.contextUsage?.percent ??
		(totalTokens !== null && contextWindow > 0 ? percentOf(totalTokens, contextWindow) : null);

	// 1. Memory / rules files (AGENTS.md etc.)
	const memoryItems: ContextBreakdownItem[] = input.agentsFiles.map((file) => ({
		name: basename(file.path) || file.path,
		tokens: estimateTextTokens(file.content),
		detail: file.path,
	}));
	const rawMemoryTokens = memoryItems.reduce((sum, item) => sum + item.tokens, 0);

	// 2. Skills (metadata injected into the system prompt)
	const skillItems: ContextBreakdownItem[] = input.skills.map((skill) => ({
		name: skill.name,
		tokens: estimateTextTokens(`${skill.name}\n${skill.description ?? ""}`) + 10,
		detail: skill.description,
	}));
	const rawSkillsTokens = skillItems.reduce((sum, item) => sum + item.tokens, 0);

	// 3. Base system prompt (deduct embedded memoryFiles & skills estimates to avoid double counting)
	const rawFullSystemTokens = estimateTextTokens(input.systemPrompt);
	const rawSystemPromptTokens = Math.max(0, rawFullSystemTokens - rawMemoryTokens - rawSkillsTokens);

	// 4. Tools (active system vs active MCP vs deferred/folded)
	const activeSet = new Set(input.activeToolNames);
	const systemToolItems: ContextBreakdownItem[] = [];
	const mcpToolItems: ContextBreakdownItem[] = [];
	const deferredItems: ContextBreakdownItem[] = [];
	let rawSystemToolsTokens = 0;
	let rawMcpToolsTokens = 0;
	let deferredTokens = 0;
	let foldedToolCount = 0;

	for (const tool of input.allTools) {
		const est =
			estimateTextTokens(tool.name) +
			estimateTextTokens(tool.description ?? "") +
			estimateJsonTokens(tool.parameters) +
			16;
		const isActive = activeSet.has(tool.name);
		if (!isActive) {
			deferredTokens += est;
			deferredItems.push({
				name: tool.name,
				tokens: est,
				detail: isMcpTool(tool) ? (tool.namespace ?? "mcp") : tool.source,
			});
			if (FOLDED_TOOL_MODES.has(input.mode.id)) {
				foldedToolCount += 1;
			}
			continue;
		}
		if (isMcpTool(tool)) {
			rawMcpToolsTokens += est;
			mcpToolItems.push({ name: tool.name, tokens: est, detail: tool.namespace });
		} else {
			rawSystemToolsTokens += est;
			systemToolItems.push({ name: tool.name, tokens: est, detail: tool.source });
		}
	}

	// 5. Model-visible branch entries. Mirrors pi's buildContextEntries: the latest compaction entry,
	// then the kept entries from its firstKeptEntryId (which precede it on the path), then everything after it.
	let lastCompactionIdx = -1;
	let lastCompactionAt: number | undefined;
	for (let i = input.branchEntries.length - 1; i >= 0; i--) {
		const entry = input.branchEntries[i];
		if (entry?.type === "compaction") {
			lastCompactionIdx = i;
			const ts = Date.parse(entry.timestamp);
			if (!Number.isNaN(ts) && ts > 0) lastCompactionAt = ts;
			break;
		}
	}
	const activeEntries = contextEntriesOf(input.branchEntries, lastCompactionIdx);
	let rawMessagesTokens = 0;
	let messageCount = 0;
	for (const entry of activeEntries) {
		const t = estimateEntryTokens(entry);
		if (t > 0) {
			rawMessagesTokens += t;
			messageCount += 1;
		}
	}

	// 6. Normalize used categories against actual totalTokens when available
	const rawUsedParts: Array<{
		key: ContextBreakdownCategoryKey;
		raw: number;
		count?: number;
		items?: ContextBreakdownItem[];
	}> = [
		{ key: "mcpTools", raw: rawMcpToolsTokens, count: mcpToolItems.length, items: mcpToolItems },
		{ key: "systemTools", raw: rawSystemToolsTokens, count: systemToolItems.length, items: systemToolItems },
		{ key: "messages", raw: rawMessagesTokens, count: messageCount },
		{ key: "systemPrompt", raw: rawSystemPromptTokens },
		{ key: "memoryFiles", raw: rawMemoryTokens, count: memoryItems.length, items: memoryItems },
		{ key: "skills", raw: rawSkillsTokens, count: skillItems.length, items: skillItems },
	];

	const rawUsedTotal = rawUsedParts.reduce((sum, part) => sum + part.raw, 0);
	const scale = totalTokens !== null && totalTokens > 0 && rawUsedTotal > 0 ? totalTokens / rawUsedTotal : 1;

	const categories: ContextBreakdownCategory[] = [];
	let allocatedUsed = 0;

	const nonZeroParts = rawUsedParts.filter((p) => p.raw > 0);
	for (let i = 0; i < nonZeroParts.length; i++) {
		const part = nonZeroParts[i];
		if (!part) continue;
		const isLast = i === nonZeroParts.length - 1;
		const scaledTokens =
			totalTokens !== null && totalTokens > 0 && isLast
				? Math.max(0, totalTokens - allocatedUsed)
				: Math.round(part.raw * scale);
		allocatedUsed += scaledTokens;

		const scaledItems = part.items?.map((item) => ({
			...item,
			tokens: Math.round(item.tokens * scale),
		}));

		categories.push({
			key: part.key,
			tokens: scaledTokens,
			percent: percentOf(scaledTokens, contextWindow),
			...(part.count !== undefined ? { count: part.count } : {}),
			...(scaledItems && scaledItems.length > 0 ? { items: scaledItems } : {}),
		});
	}

	// 7. Autocompact buffer & free space
	const reserveTokens = input.compactionSettings.enabled ? Math.max(0, input.compactionSettings.reserveTokens) : 0;
	const thresholdTokens = Math.max(0, contextWindow - reserveTokens);
	const remainingTokens = totalTokens === null ? null : Math.max(0, thresholdTokens - totalTokens);

	// Past the threshold the used tokens eat into the reserve; show only what is left so the bar never exceeds 100%.
	const bufferTokens =
		totalTokens !== null && contextWindow > 0
			? Math.min(reserveTokens, Math.max(0, contextWindow - totalTokens))
			: reserveTokens;
	if (bufferTokens > 0) {
		categories.push({
			key: "autocompactBuffer",
			tokens: bufferTokens,
			percent: percentOf(bufferTokens, contextWindow),
		});
	}

	if (contextWindow > 0 && totalTokens !== null) {
		const freeTokens = Math.max(0, contextWindow - totalTokens - reserveTokens);
		categories.push({
			key: "freeSpace",
			tokens: freeTokens,
			percent: percentOf(freeTokens, contextWindow),
		});
	}

	return {
		sessionId: input.sessionId,
		totalTokens,
		contextWindow,
		percent,
		autocompact: {
			enabled: input.compactionSettings.enabled,
			reserveTokens,
			keepRecentTokens: input.compactionSettings.keepRecentTokens,
			thresholdTokens,
			remainingTokens,
		},
		...(lastCompactionAt !== undefined ? { lastCompactionAt } : {}),
		mode: {
			id: input.mode.id,
			label: input.mode.label,
			...(foldedToolCount > 0 ? { foldedToolCount } : {}),
		},
		categories,
		...(deferredItems.length > 0
			? {
					deferredTools: {
						count: deferredItems.length,
						tokens: deferredTokens,
						items: deferredItems,
					},
				}
			: {}),
	};
}
