import type { SessionTreeNode, SessionTreeSnapshot, UsageInfo } from "@argon/shared";

export interface TreePathStats {
	nodeCount: number;
	turnCount: number;
	llmCallCount: number;
	toolCallCount: number;
	usage?: UsageInfo;
	previousContextTokens?: number;
}

/** End-of-turn context size: the last LLM call's totalTokens in this node. */
export function nodeContextTokens(node: SessionTreeNode): number | undefined {
	for (let i = node.steps.length - 1; i >= 0; i--) {
		const step = node.steps[i];
		if (step?.kind === "llm_call" && step.usage?.totalTokens) {
			return step.usage.totalTokens;
		}
	}
	return undefined;
}

/** Percentage of prompt tokens served from cache (0-100), or undefined when none. */
export function cacheHitPercent(usage: Pick<UsageInfo, "input" | "cacheRead" | "cacheWrite">): number | undefined {
	const totalInput = usage.input + usage.cacheRead + usage.cacheWrite;
	if (totalInput <= 0 || usage.cacheRead <= 0) return undefined;
	return Math.round((usage.cacheRead / totalInput) * 100);
}

/** Aggregate cumulative stats along the branch from the root down to `nodeId`. */
export function computePathStats(snapshot: SessionTreeSnapshot, nodeId: string): TreePathStats {
	const byId = new Map(snapshot.nodes.map((n) => [n.id, n]));
	const visited = new Set<string>();
	const stats: TreePathStats = {
		nodeCount: 0,
		turnCount: 0,
		llmCallCount: 0,
		toolCallCount: 0,
	};
	let usage: UsageInfo | undefined;

	let cursorId: string | null | undefined = nodeId;
	while (cursorId && !visited.has(cursorId)) {
		visited.add(cursorId);
		const node = byId.get(cursorId);
		if (!node) break;

		stats.nodeCount += 1;
		if (node.kind === "turn") stats.turnCount += 1;
		stats.llmCallCount += node.llmCallCount;
		stats.toolCallCount += node.toolCallCount;

		if (node.totalUsage) {
			usage ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costTotal: 0 };
			usage.input += node.totalUsage.input;
			usage.output += node.totalUsage.output;
			usage.cacheRead += node.totalUsage.cacheRead;
			usage.cacheWrite += node.totalUsage.cacheWrite;
			usage.totalTokens += node.totalUsage.totalTokens;
			usage.costTotal += node.totalUsage.costTotal;
		}

		if (node.id !== nodeId && stats.previousContextTokens === undefined) {
			const ctx = nodeContextTokens(node);
			if (ctx !== undefined) stats.previousContextTokens = ctx;
		}

		cursorId = node.parentId;
	}

	if (usage) stats.usage = usage;
	return stats;
}
