import type {
	TrajectoryFork,
	TrajectoryForkBranch,
	TrajectoryItem,
	TrajectoryMilestone,
	TrajectoryRecord,
	TrajectoryRequest,
	TrajectorySnapshot,
	TrajectoryTurn,
	UsageInfo,
} from "@argon/shared";

/** Where a row comes from: the shown branch, or a side branch opened under a fork row (decisions D54). */
export type TrajectorySource = "main" | `branch:${string}`;

export function branchSource(fork: TrajectoryFork, branch: TrajectoryForkBranch): TrajectorySource {
	return `branch:${fork.atEntryId}:${branch.leafId}`;
}

export const rowId = {
	turn: (turn: TrajectoryTurn) => `turn:${turn.id}`,
	request: (request: TrajectoryRequest) => `req:${request.entryId}`,
	record: (record: TrajectoryRecord) => `rec:${record.id}`,
	milestone: (milestone: TrajectoryMilestone) => `ms:${milestone.entryId}`,
	branch: (fork: TrajectoryFork, branch: TrajectoryForkBranch) => `br:${fork.atEntryId}:${branch.leafId}`,
};

/** A resolved row: what the inspector shows. */
export type TrajectoryElement =
	| { kind: "turn"; turn: TrajectoryTurn }
	| { kind: "request"; turn: TrajectoryTurn; request: TrajectoryRequest }
	| { kind: "record"; turn: TrajectoryTurn; request?: TrajectoryRequest; record: TrajectoryRecord }
	| { kind: "milestone"; milestone: TrajectoryMilestone }
	| { kind: "branch"; fork: TrajectoryFork; branch: TrajectoryForkBranch };

/** Every fork reachable from the items, in order (for resolving branch rows). */
export function forksOf(items: readonly TrajectoryItem[]): TrajectoryFork[] {
	const forks: TrajectoryFork[] = [];
	for (const item of items) {
		if (item.type !== "turn") {
			if (item.fork) forks.push(item.fork);
			continue;
		}
		if (item.opener.kind !== "none" && item.opener.fork) forks.push(item.opener.fork);
		for (const child of item.children) {
			if (child.type === "record") {
				if ("fork" in child.record && child.record.fork) forks.push(child.record.fork);
				continue;
			}
			for (const record of child.records) if (record.kind === "tool" && record.fork) forks.push(record.fork);
			if (child.fork) forks.push(child.fork);
		}
	}
	return forks;
}

export function findElement(items: readonly TrajectoryItem[], id: string): TrajectoryElement | undefined {
	for (const item of items) {
		if (item.type !== "turn") {
			if (rowId.milestone(item) === id) return { kind: "milestone", milestone: item };
			continue;
		}
		if (rowId.turn(item) === id) return { kind: "turn", turn: item };
		for (const child of item.children) {
			if (child.type === "record") {
				if (rowId.record(child.record) === id) return { kind: "record", turn: item, record: child.record };
				continue;
			}
			if (rowId.request(child) === id) return { kind: "request", turn: item, request: child };
			for (const record of child.records)
				if (rowId.record(record) === id) return { kind: "record", turn: item, request: child, record };
		}
	}
	if (id.startsWith("br:")) {
		for (const fork of forksOf(items))
			for (const branch of fork.branches)
				if (rowId.branch(fork, branch) === id) return { kind: "branch", fork, branch };
	}
	return undefined;
}

/** Entry id → the row and turn that show it, for chat ↔ trajectory locating. */
export function entryRows(items: readonly TrajectoryItem[]): Map<string, { rowId: string; turnId?: string }> {
	const map = new Map<string, { rowId: string; turnId?: string }>();
	for (const item of items) {
		if (item.type !== "turn") {
			map.set(item.entryId, { rowId: rowId.milestone(item) });
			continue;
		}
		const turnId = item.id;
		if (item.opener.kind !== "none") map.set(item.opener.entryId, { rowId: rowId.turn(item), turnId });
		for (const child of item.children) {
			if (child.type === "record") {
				map.set(child.record.entryId, { rowId: rowId.record(child.record), turnId });
				continue;
			}
			map.set(child.entryId, { rowId: rowId.request(child), turnId });
			for (const record of child.records)
				if (record.kind === "tool" && record.resultEntryId)
					map.set(record.resultEntryId, { rowId: rowId.record(record), turnId });
		}
	}
	return map;
}

/**
 * Apply a `tailItems` refresh: keep the items before the first refreshed one, then the refreshed ones.
 * Falls back to the tail alone when it does not overlap (the caller then reloads in full).
 */
export function mergeTail(previous: TrajectorySnapshot, tail: TrajectorySnapshot): TrajectorySnapshot | undefined {
	const first = tail.items[0];
	const key = (item: TrajectoryItem) => (item.type === "turn" ? `t:${item.id}` : `m:${item.entryId}`);
	if (!first) return undefined;
	const at = previous.items.findIndex((item) => key(item) === key(first));
	if (at < 0) return undefined;
	return { ...tail, partial: false, items: [...previous.items.slice(0, at), ...tail.items] };
}

/** Prompt-side tokens: everything the model read, cached or not. */
export function inputTokens(usage: UsageInfo | undefined): number | undefined {
	if (!usage) return undefined;
	const total = usage.input + usage.cacheRead + usage.cacheWrite;
	return total > 0 ? total : undefined;
}

/** Share of the prompt read from cache, 0–100, when the request had any prompt tokens. */
export function cacheHitPercent(usage: UsageInfo | undefined): number | undefined {
	const total = inputTokens(usage);
	if (!usage || !total) return undefined;
	return Math.round((usage.cacheRead / total) * 100);
}

export function timeToFirstToken(request: Pick<TrajectoryRequest, "durationMs" | "generationMs">): number | undefined {
	if (request.durationMs === undefined || request.generationMs === undefined) return undefined;
	const ms = request.durationMs - request.generationMs;
	return ms >= 0 ? ms : undefined;
}

export function turnDuration(turn: TrajectoryTurn): number | undefined {
	if (turn.endedAt === undefined) return undefined;
	const ms = turn.endedAt - turn.startedAt;
	return ms > 0 ? ms : undefined;
}

/** Records of a request filtered by the display options. */
export function visibleRecords(
	records: readonly TrajectoryRecord[],
	display: { thinking: boolean },
): TrajectoryRecord[] {
	return display.thinking ? [...records] : records.filter((record) => record.kind !== "thinking");
}

/** The request whose model differs from the one before it (the list shows the model only then). */
export function modelChanged(previous: TrajectoryRequest | undefined, request: TrajectoryRequest): boolean {
	return Boolean(request.model) && previous?.model !== request.model;
}

export function shortModel(model: string | undefined): string | undefined {
	return model?.split("/").at(-1);
}

/** Compact duration for dense rows, with unit symbols in every locale: 52ms, 9.4s, 1m 23s. */
export function shortDuration(ms: number): string {
	if (ms < 1000) return `${Math.round(ms)}ms`;
	const seconds = ms / 1000;
	if (seconds < 10) return `${seconds.toFixed(1)}s`;
	if (seconds < 60) return `${Math.round(seconds)}s`;
	const total = Math.round(seconds);
	const minutes = Math.floor(total / 60);
	if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** One-line preview without Markdown markers (`**bold**`, `code`, headings, list bullets). */
export function plainPreview(text: string): string {
	return text
		.replace(/\*\*|__|`/g, "")
		.replace(/^\s*(#{1,6}|[-*+]|\d+\.)\s+/, "")
		.trim();
}
