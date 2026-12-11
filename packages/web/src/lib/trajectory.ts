import type { SessionTreeNode, SessionTreeSnapshot, SessionTreeStep, UsageInfo } from "@argon/shared";
import { cacheHitPercent, nodeContextTokens } from "./tree-stats";
import { buildTurnTimeline } from "./tree-steps";

export interface BranchOption {
	nodeId: string;
	tailEntryId: string;
	latestLeafEntryId: string;
	preview: string;
	timestamp: number;
	turnCount: number;
	isActive: boolean;
	label?: string;
}

export interface ActiveTrajectoryRow {
	node: SessionTreeNode;
	turnNumber?: number;
	contextTokens?: number;
	contextDelta?: number;
	durationMs?: number;
	siblings?: BranchOption[];
	activeSiblingIndex?: number;
}

export interface OutlineRow {
	node: SessionTreeNode;
	depth: number;
	turnNumber?: number;
	isLastChild: boolean;
	ancestorGuides: boolean[];
	contextTokens?: number;
}

export interface SessionTrajectoryStats {
	turnCount: number;
	llmCallCount: number;
	toolCallCount: number;
	totalDurationMs: number;
	usage?: UsageInfo;
	cacheHitPercent?: number;
	lastCompactionAt?: number;
	branchCount: number;
}

export interface TimelineSpan {
	id: string;
	nodeId: string;
	stepId?: string;
	toolCallId?: string;
	kind: "llm" | "tool";
	label: string;
	startMs: number;
	durationMs: number;
	isError?: boolean;
}

/** Walk down a branch from `startId`, picking the latest child at each split until reaching a leaf. */
export function latestLeafOf(byId: ReadonlyMap<string, SessionTreeNode>, startId: string): string {
	let current: SessionTreeNode | undefined = byId.get(startId);
	if (!current) return startId;
	const visited = new Set<string>([current.id]);
	while (current.childIds.length > 0) {
		const children: SessionTreeNode[] = current.childIds
			.map((id) => byId.get(id))
			.filter((n): n is SessionTreeNode => Boolean(n && !visited.has(n.id)));
		if (children.length === 0) break;
		children.sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));
		const next: SessionTreeNode | undefined = children[children.length - 1];
		if (!next) break;
		visited.add(next.id);
		current = next;
	}
	return current.tailEntryId;
}

function countSubtreeTurns(byId: ReadonlyMap<string, SessionTreeNode>, startId: string): number {
	const stack = [startId];
	const visited = new Set<string>();
	let turns = 0;
	while (stack.length > 0) {
		const id = stack.pop();
		if (!id || visited.has(id)) continue;
		visited.add(id);
		const node = byId.get(id);
		if (!node) continue;
		if (node.kind === "turn") turns += 1;
		for (const childId of node.childIds) stack.push(childId);
	}
	return turns;
}

function branchPreviewOf(node: SessionTreeNode): string {
	return node.userPreview ?? node.assistantPreview ?? node.label ?? "";
}

function nodeDurationMs(node: SessionTreeNode): number | undefined {
	let total = 0;
	let hasAny = false;
	for (const step of node.steps) {
		if (typeof step.durationMs === "number" && Number.isFinite(step.durationMs) && step.durationMs > 0) {
			total += step.durationMs;
			hasAny = true;
		}
	}
	if (hasAny) return total;
	if (node.steps.length >= 2) {
		const first = node.steps[0]?.timestamp ?? 0;
		const last = node.steps[node.steps.length - 1]?.timestamp ?? 0;
		if (first > 0 && last > first) return last - first;
	}
	return undefined;
}

function buildBranchOptions(
	byId: ReadonlyMap<string, SessionTreeNode>,
	siblingIds: readonly string[],
	activeNodeId: string,
): { siblings: BranchOption[]; activeSiblingIndex: number } {
	const sorted = siblingIds
		.map((id) => byId.get(id))
		.filter((n): n is SessionTreeNode => Boolean(n))
		.sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));

	const siblings: BranchOption[] = sorted.map((node) => ({
		nodeId: node.id,
		tailEntryId: node.tailEntryId,
		latestLeafEntryId: latestLeafOf(byId, node.id),
		preview: branchPreviewOf(node),
		timestamp: node.timestamp,
		turnCount: countSubtreeTurns(byId, node.id),
		isActive: node.id === activeNodeId,
		label: node.label,
	}));
	const activeSiblingIndex = Math.max(
		0,
		siblings.findIndex((option) => option.isActive),
	);
	return { siblings, activeSiblingIndex };
}

/**
 * Build the ordered list of nodes along the currently active branch from root to leaf,
 * enriching each node with turn numbers, context deltas, durations, and sibling branch options.
 */
export function buildActiveTrajectory(snapshot: SessionTreeSnapshot | undefined): ActiveTrajectoryRow[] {
	if (!snapshot || snapshot.nodes.length === 0) return [];
	const byId = new Map(snapshot.nodes.map((n) => [n.id, n]));

	const activeChain: SessionTreeNode[] = [];
	if (snapshot.activeLeafId) {
		const visited = new Set<string>();
		let cursor = byId.get(snapshot.activeLeafId);
		while (cursor && !visited.has(cursor.id)) {
			visited.add(cursor.id);
			activeChain.push(cursor);
			cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
		}
		activeChain.reverse();
	} else {
		// Fallback: follow isOnActivePath from roots.
		const visited = new Set<string>();
		let levelIds = snapshot.rootIds;
		while (levelIds.length > 0) {
			const active =
				levelIds.map((id) => byId.get(id)).find((n): n is SessionTreeNode => Boolean(n?.isOnActivePath)) ??
				byId.get(levelIds[0] ?? "");
			if (!active || visited.has(active.id)) break;
			visited.add(active.id);
			activeChain.push(active);
			levelIds = active.childIds;
		}
	}

	const rows: ActiveTrajectoryRow[] = [];
	let turnCounter = 0;
	let previousContextTokens: number | undefined;

	for (const node of activeChain) {
		let turnNumber: number | undefined;
		if (node.kind === "turn") {
			turnCounter += 1;
			turnNumber = turnCounter;
		}

		const contextTokens = nodeContextTokens(node);
		const contextDelta =
			contextTokens !== undefined && previousContextTokens !== undefined
				? contextTokens - previousContextTokens
				: undefined;
		if (contextTokens !== undefined) {
			previousContextTokens = contextTokens;
		} else if (node.kind === "compaction") {
			previousContextTokens = undefined;
		}

		const parentSiblingIds = node.parentId ? (byId.get(node.parentId)?.childIds ?? []) : snapshot.rootIds;
		const siblingMeta = parentSiblingIds.length > 1 ? buildBranchOptions(byId, parentSiblingIds, node.id) : undefined;

		rows.push({
			node,
			turnNumber,
			contextTokens,
			contextDelta,
			durationMs: nodeDurationMs(node),
			siblings: siblingMeta?.siblings,
			activeSiblingIndex: siblingMeta?.activeSiblingIndex,
		});
	}

	return rows;
}

/**
 * Flatten the full session tree into a single-column vertical outline with indentation guides.
 */
export function buildOutlineRows(snapshot: SessionTreeSnapshot | undefined): OutlineRow[] {
	if (!snapshot || snapshot.nodes.length === 0) return [];
	const byId = new Map(snapshot.nodes.map((n) => [n.id, n]));
	const rows: OutlineRow[] = [];
	const visited = new Set<string>();

	const visit = (nodeId: string, depth: number, turnBase: number, isLastChild: boolean, ancestorGuides: boolean[]) => {
		if (visited.has(nodeId)) return;
		const node = byId.get(nodeId);
		if (!node) return;
		visited.add(nodeId);

		const nextTurn = node.kind === "turn" ? turnBase + 1 : turnBase;
		rows.push({
			node,
			depth,
			turnNumber: node.kind === "turn" ? nextTurn : undefined,
			isLastChild,
			ancestorGuides,
			contextTokens: nodeContextTokens(node),
		});

		const children = node.childIds
			.map((id) => byId.get(id))
			.filter((n): n is SessionTreeNode => Boolean(n))
			.sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));

		const nextGuides = depth === 0 ? ancestorGuides : [...ancestorGuides, !isLastChild];
		children.forEach((child, idx) => {
			visit(child.id, depth + 1, nextTurn, idx === children.length - 1, nextGuides);
		});
	};

	const roots = snapshot.rootIds
		.map((id) => byId.get(id))
		.filter((n): n is SessionTreeNode => Boolean(n))
		.sort((a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id));

	roots.forEach((root, idx) => {
		visit(root.id, 0, 0, idx === roots.length - 1, []);
	});

	return rows;
}

/** Aggregate cumulative stats along the active branch from root to active leaf. */
export function computeSessionTrajectoryStats(snapshot: SessionTreeSnapshot | undefined): SessionTrajectoryStats {
	if (!snapshot || snapshot.nodes.length === 0) {
		return {
			turnCount: 0,
			llmCallCount: 0,
			toolCallCount: 0,
			totalDurationMs: 0,
			branchCount: snapshot?.branchCount ?? 0,
		};
	}

	const rows = buildActiveTrajectory(snapshot);
	let turnCount = 0;
	let llmCallCount = 0;
	let toolCallCount = 0;
	let totalDurationMs = 0;
	let lastCompactionAt: number | undefined;
	let usage: UsageInfo | undefined;

	for (const { node, durationMs } of rows) {
		if (node.kind === "turn") turnCount += 1;
		if (node.kind === "compaction" && node.timestamp > 0) {
			lastCompactionAt = Math.max(lastCompactionAt ?? 0, node.timestamp);
		}
		llmCallCount += node.llmCallCount;
		toolCallCount += node.toolCallCount;
		if (durationMs) totalDurationMs += durationMs;

		if (node.totalUsage) {
			usage ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costTotal: 0 };
			usage.input += node.totalUsage.input;
			usage.output += node.totalUsage.output;
			usage.cacheRead += node.totalUsage.cacheRead;
			usage.cacheWrite += node.totalUsage.cacheWrite;
			usage.totalTokens += node.totalUsage.totalTokens;
			usage.costTotal += node.totalUsage.costTotal;
		}
	}

	return {
		turnCount,
		llmCallCount,
		toolCallCount,
		totalDurationMs,
		usage,
		cacheHitPercent: usage ? cacheHitPercent(usage) : undefined,
		lastCompactionAt,
		branchCount: snapshot.branchCount,
	};
}

function stepMatchesQuery(step: SessionTreeStep, q: string): boolean {
	if (step.preview.toLowerCase().includes(q)) return true;
	if (step.label?.toLowerCase().includes(q)) return true;
	if (step.model?.toLowerCase().includes(q)) return true;
	if (step.toolNames?.some((name) => name.toLowerCase().includes(q))) return true;
	if (step.toolCalls?.some((call) => call.name.toLowerCase().includes(q))) return true;
	return false;
}

/** Check whether a node matches a user search query. */
export function nodeMatchesQuery(node: SessionTreeNode, query: string): boolean {
	const q = query.trim().toLowerCase();
	if (!q) return true;
	if (node.userPreview?.toLowerCase().includes(q)) return true;
	if (node.assistantPreview?.toLowerCase().includes(q)) return true;
	if (node.label?.toLowerCase().includes(q)) return true;
	if (node.model?.toLowerCase().includes(q)) return true;
	return node.steps.some((step) => stepMatchesQuery(step, q));
}

/** Filter a list of trajectory nodes by search query. */
export function filterTrajectoryNodes<T extends { node: SessionTreeNode }>(rows: readonly T[], query: string): T[] {
	const q = query.trim().toLowerCase();
	if (!q) return [...rows];
	return rows.filter((row) => nodeMatchesQuery(row.node, q));
}

/**
 * Extract ordered LLM and tool execution spans for the expanded timeline overview bar.
 * Falls back to sequential synthetic durations when step timestamps or durations are absent.
 */
export function buildTimelineSpans(rows: readonly ActiveTrajectoryRow[]): TimelineSpan[] {
	const spans: TimelineSpan[] = [];
	let syntheticCursor = 0;

	for (const { node } of rows) {
		const timeline = buildTurnTimeline(node.steps);
		let llmIndex = 0;
		for (const item of timeline) {
			if (item.type === "llm") {
				llmIndex += 1;
				const dur = item.step.durationMs && item.step.durationMs > 0 ? item.step.durationMs : 400;
				const start = item.step.timestamp > 0 ? item.step.timestamp : syntheticCursor;
				spans.push({
					id: `${node.id}:${item.step.entryId}`,
					nodeId: node.id,
					stepId: item.step.entryId,
					kind: "llm",
					label: `REQ #${llmIndex}`,
					startMs: start,
					durationMs: dur,
					isError: item.step.isError || item.step.aborted,
				});
				syntheticCursor = Math.max(syntheticCursor + dur, start + dur);

				for (const paired of item.calls) {
					const toolDur = paired.result?.durationMs && paired.result.durationMs > 0 ? paired.result.durationMs : 250;
					const toolStart =
						paired.result?.timestamp && paired.result.timestamp > 0 ? paired.result.timestamp : syntheticCursor;
					spans.push({
						id: `${node.id}:${paired.call.id}`,
						nodeId: node.id,
						stepId: paired.result?.entryId ?? item.step.entryId,
						toolCallId: paired.call.id,
						kind: "tool",
						label: paired.call.name,
						startMs: toolStart,
						durationMs: toolDur,
						isError: paired.result?.isError,
					});
					syntheticCursor = Math.max(syntheticCursor + toolDur, toolStart + toolDur);
				}
			} else if (item.step.kind === "tool_result") {
				const toolDur = item.step.durationMs && item.step.durationMs > 0 ? item.step.durationMs : 250;
				const toolStart = item.step.timestamp > 0 ? item.step.timestamp : syntheticCursor;
				spans.push({
					id: `${node.id}:${item.step.entryId}`,
					nodeId: node.id,
					stepId: item.step.entryId,
					kind: "tool",
					label: item.step.toolNames?.[0] ?? "tool",
					startMs: toolStart,
					durationMs: toolDur,
					isError: item.step.isError,
				});
				syntheticCursor = Math.max(syntheticCursor + toolDur, toolStart + toolDur);
			}
		}
	}

	return spans;
}
