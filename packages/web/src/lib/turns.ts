/**
 * Turn layout for the transcript. A turn is the run of assistant items after a user message. Its last
 * text that no tool call follows is the answer; everything before it (thinking, commentary, tool
 * calls) is the process, which folds into one line by the user's preference (see `defaultOpen`). This is a pure view of
 * SessionState (no state of its own beyond the user's open/closed choices), so it never competes
 * with the shared reducer.
 */

import type { AssistantBlock, FileDiff, ToolCallState, ToolDisplay, TranscriptItem } from "@argon/shared";
import type { ProcessFoldMode } from "@/lib/process-fold";

export type AssistantItem = Extract<TranscriptItem, { kind: "assistant" }>;
export type UserItem = Extract<TranscriptItem, { kind: "user" }>;
export type ToolCallBlock = Extract<AssistantBlock, { type: "toolCall" }>;

/** One piece of a turn's process, rendered as one transcript row. */
export type ProcessSegment =
	| { type: "text"; key: string; text: string; streaming: boolean }
	| { type: "thinking"; key: string; text: string; streaming: boolean }
	/**
	 * Consecutive tool calls (no text between them). Thoughts between two of its calls are steps of the
	 * same work and stay with it; `calls` is just the calls, in order.
	 */
	| { type: "tools"; key: string; calls: ToolCallBlock[]; steps: ToolStep[] };

export type ThinkingStep = { type: "thinking"; key: string; text: string; streaming: boolean };
export type ToolStep = { type: "call"; call: ToolCallBlock } | ThinkingStep;

export interface Turn {
	/** The first assistant item's id. */
	id: string;
	user?: UserItem;
	items: AssistantItem[];
	process: ProcessSegment[];
	/** The answer: text blocks of the last item after its last tool call. */
	answer: { item: AssistantItem; blocks: AssistantBlock[] } | undefined;
	/** Some item is still streaming, or the session is running and this is the last turn. */
	live: boolean;
}

export type TranscriptRow =
	/** Finished outputs (e.g. generated images) of a process group, kept visible below its fold. */
	| { kind: "artifacts"; key: string; turn: Turn; group: ProcessSegment[] }
	| { kind: "item"; key: string; item: TranscriptItem }
	/**
	 * A fold over a group of process segments: the whole process, or with `splitAtText` the thinking and
	 * tool calls between two texts. One row holds the header line and, when `open`, the segments under
	 * it, so folding is one height change (animated, and kept in place by the transcript's scroll anchor).
	 * `first` is the turn's first group.
	 */
	| {
			kind: "turnHeader";
			key: string;
			turn: Turn;
			groupId: string;
			group: ProcessSegment[];
			first: boolean;
			live: boolean;
			open: boolean;
	  }
	/** A process segment shown without a fold. */
	| { kind: "segment"; key: string; turn: Turn; segment: ProcessSegment }
	| { kind: "answer"; key: string; turn: Turn };

function isToolCall(block: AssistantBlock): block is ToolCallBlock {
	return block.type === "toolCall";
}

/** Text a block shows; empty text and redacted thinking show nothing. */
function visible(block: AssistantBlock): boolean {
	if (block.type === "toolCall") return true;
	if (block.type === "thinking" && block.redacted) return false;
	return block.text.trim() !== "";
}

export function buildTurn(items: AssistantItem[], user: UserItem | undefined, running: boolean): Turn {
	const last = items.at(-1);
	if (!last) throw new Error("A turn has at least one assistant item");
	const lastTool = last.blocks.findLastIndex(isToolCall);
	// The answer starts at the first text after the last tool call; thinking before it is process.
	const answerStart = last.blocks.findIndex((block, i) => i > lastTool && block.type === "text" && visible(block));
	const answerBlocks = answerStart === -1 ? [] : last.blocks.slice(answerStart).filter((b) => b.type === "text");
	const process: ProcessSegment[] = [];
	// Everything between two texts (thoughts and tool calls) is one piece of work. A run with a call is
	// one tools segment; a run of thoughts alone stays as thoughts. The run's key is its first step's, so
	// a thought that a call later joins keeps its row.
	let run: ToolStep[] = [];
	let runKey = "";
	const flush = () => {
		const calls = run.flatMap((step) => (step.type === "call" ? [step.call] : []));
		if (calls.length) process.push({ type: "tools", key: runKey, calls, steps: run });
		else process.push(...(run as ThinkingStep[]));
		run = [];
	};
	for (const item of items) {
		const end = item === last && answerStart !== -1 ? answerStart : item.blocks.length;
		for (let i = 0; i < end; i++) {
			const block = item.blocks[i];
			if (!block || !visible(block)) continue;
			const key = `${item.id}:${i}`;
			const streaming = item.streaming && i === item.blocks.length - 1;
			if (block.type === "text") {
				flush();
				process.push({ type: "text", key, text: block.text, streaming });
				continue;
			}
			if (!run.length) runKey = key;
			run.push(
				block.type === "toolCall"
					? { type: "call", call: block }
					: { type: "thinking", key, text: block.text, streaming },
			);
		}
	}
	flush();
	return {
		id: items[0]?.id ?? last.id,
		user,
		items,
		process,
		answer: answerBlocks.length ? { item: last, blocks: answerBlocks } : undefined,
		live: running || items.some((item) => item.streaming),
	};
}

export interface ProcessGroup {
	/** The turn id for the whole process; else the first segment's key. */
	id: string;
	segments: ProcessSegment[];
	/** The turn's last group while it runs. */
	live: boolean;
}

/**
 * How a group of process segments is shown:
 * - "closed": folded into one `turnHeader` row.
 * - "open": expanded beneath a `turnHeader` row so the user can fold it shut again.
 * - "inline": segments flow directly in the transcript without a `turnHeader` wrapper.
 */
export type FoldState = "closed" | "open" | "inline";

/** Decides how a group is shown; `last` is the turn's last group. */
export type ResolveFold = (turn: Turn, group: ProcessGroup, last: boolean) => FoldState;

/**
 * Group the transcript into rows. With `splitAtText`, texts in the process stay visible and split it
 * into several folds (thinking and tool calls between texts); otherwise the whole process is one fold.
 */
export function transcriptRows(
	items: readonly TranscriptItem[],
	running: boolean,
	resolveFold: ResolveFold,
	splitAtText = false,
	hasArtifacts: (segments: readonly ProcessSegment[]) => boolean = () => false,
): TranscriptRow[] {
	const rows: TranscriptRow[] = [];
	let user: UserItem | undefined;
	let index = 0;
	while (index < items.length) {
		const item = items[index];
		if (!item) break;
		if (item.kind !== "assistant") {
			if (item.kind === "user") user = item;
			rows.push({ kind: "item", key: `item-${item.id}`, item });
			index++;
			continue;
		}
		const group: AssistantItem[] = [];
		while (items[index]?.kind === "assistant") group.push(items[index++] as AssistantItem);
		const turn = buildTurn(group, user, running && index === items.length);
		if (splitAtText) pushSplit(rows, turn, resolveFold, hasArtifacts);
		else if (turn.process.length > 0)
			pushGroup(
				rows,
				turn,
				{ id: turn.id, segments: turn.process, live: turn.live },
				true,
				true,
				resolveFold,
				hasArtifacts,
			);
		if (hasAnswerRow(turn)) rows.push({ kind: "answer", key: `answer-${turn.id}`, turn });
	}
	return rows;
}

/**
 * A running turn gets its answer row only once there is something to show: an empty row would push the
 * live status line down a step the moment the model's reply opens.
 */
function hasAnswerRow(turn: Turn): boolean {
	if (turn.answer || !turn.live) return true;
	const last = turn.items.at(-1);
	return !!last && (!!last.errorMessage || last.stopReason === "error" || last.stopReason === "aborted");
}

function isLoneFinishedThought(segments: readonly ProcessSegment[], live: boolean): boolean {
	return !live && segments.length === 1 && segments[0]?.type === "thinking";
}

function pushGroup(
	rows: TranscriptRow[],
	turn: Turn,
	group: ProcessGroup,
	first: boolean,
	last: boolean,
	resolveFold: ResolveFold,
	hasArtifacts: (segments: readonly ProcessSegment[]) => boolean = () => false,
): boolean {
	const folded = pushFold(rows, turn, group, first, last, resolveFold);
	if (hasArtifacts(group.segments))
		rows.push({ kind: "artifacts", key: `artifacts-${group.id}`, turn, group: group.segments });
	return folded;
}

function pushFold(
	rows: TranscriptRow[],
	turn: Turn,
	group: ProcessGroup,
	first: boolean,
	last: boolean,
	resolveFold: ResolveFold,
): boolean {
	// A lone finished thought needs no outer fold: ThinkingBlock already folds into one line.
	if (isLoneFinishedThought(group.segments, group.live)) {
		const only = group.segments[0]!;
		rows.push({ kind: "segment", key: `seg-${only.key}`, turn, segment: only });
		return false;
	}
	const state = resolveFold(turn, group, last);
	if (state === "inline") {
		for (const segment of group.segments) rows.push({ kind: "segment", key: `seg-${segment.key}`, turn, segment });
		return false;
	}
	const open = state === "open";
	rows.push({
		kind: "turnHeader",
		key: `head-${group.id}`,
		turn,
		groupId: group.id,
		group: group.segments,
		first,
		live: group.live,
		open,
	});
	return true;
}

function pushSplit(
	rows: TranscriptRow[],
	turn: Turn,
	resolveFold: ResolveFold,
	hasArtifacts: (segments: readonly ProcessSegment[]) => boolean,
): void {
	// Runs of thinking / tools, with the texts between them.
	const parts: (ProcessSegment[] | ProcessSegment)[] = [];
	for (const segment of turn.process) {
		const previous = parts.at(-1);
		if (segment.type === "text") parts.push(segment);
		else if (Array.isArray(previous)) previous.push(segment);
		else parts.push([segment]);
	}
	const lastGroup = parts.findLastIndex(Array.isArray);
	let first = true;
	parts.forEach((part, i) => {
		if (!Array.isArray(part)) {
			rows.push({ kind: "segment", key: `seg-${part.key}`, turn, segment: part });
			return;
		}
		const last = i === lastGroup;
		// The last group speaks for the running turn (its header carries the live status), even while
		// a text after it streams.
		const live = turn.live && last;
		const only = part[0];
		if (
			pushGroup(rows, turn, { id: only?.key ?? turn.id, segments: part, live }, first, last, resolveFold, hasArtifacts)
		) {
			first = false;
		}
	});
}

/**
 * Whether a turn's process is shown before the user toggles it. While a turn runs, text after the last
 * tool call may still be commentary (the next call is not known yet), so "auto" keeps the process open
 * until the turn ends. A finished turn without an answer (a failure, a stop) stays open in every mode.
 */
export function defaultOpen(turn: Turn): boolean {
	return turn.live || turn.answer === undefined;
}

/**
 * Default fold state before user overrides, by the user's fold mode. A running turn always has its header
 * (open under it in "auto"), so when it ends the same line turns into the summary instead of a header
 * appearing out of nowhere. A finished turn without an answer flows inline in every mode (there is
 * nothing to fold it under).
 */
export function defaultFold(turn: Turn, mode: ProcessFoldMode = "auto"): FoldState {
	if (!turn.live && turn.answer === undefined) return "inline";
	if (mode === "expanded") return "open";
	if (mode === "collapsed") return "closed";
	return turn.live ? "open" : "closed";
}

// ---------------------------------------------------------------------------
// Tool summaries
// ---------------------------------------------------------------------------

export type ToolCategory = "read" | "search" | "list" | "command" | "edit" | "other";

export interface CategoryCount {
	category: ToolCategory;
	/** Tool title for "other". */
	title?: string;
	count: number;
}

export interface ToolLike {
	toolCallId: string;
	name: string;
	display?: ToolDisplay;
}

/** Calls to count for a summary: a script (codemode) counts as the calls it made. */
export function flattenCalls(calls: readonly ToolLike[], tools: Record<string, ToolCallState>): ToolLike[] {
	const out: ToolLike[] = [];
	const children = childrenByParent(tools);
	const visit = (call: ToolLike) => {
		const display = call.display ?? tools[call.toolCallId]?.display;
		const nested = children.get(call.toolCallId);
		if (display?.kind === "script" && nested?.length) for (const child of nested) visit(child);
		else out.push({ ...call, display });
	};
	for (const call of calls) visit(call);
	return out;
}

function childrenByParent(tools: Record<string, ToolCallState>): Map<string, ToolCallState[]> {
	const map = new Map<string, ToolCallState[]>();
	for (const tool of Object.values(tools)) {
		if (!tool.parentToolCallId) continue;
		const list = map.get(tool.parentToolCallId);
		if (list) list.push(tool);
		else map.set(tool.parentToolCallId, [tool]);
	}
	for (const list of map.values())
		list.sort((a, b) => a.toolCallId.localeCompare(b.toolCallId, "en", { numeric: true }));
	return map;
}

export function categoryOf(display: ToolDisplay | undefined): ToolCategory {
	switch (display?.kind) {
		case "file_read":
			return "read";
		case "search":
			return display.mode === "list" ? "list" : "search";
		case "shell":
			return "command";
		case "file_change":
			return "edit";
		default:
			return "other";
	}
}

/** Counts in first-seen order. Edits count files; other tools count calls; "other" splits by title. */
export function summarize(calls: readonly ToolLike[]): CategoryCount[] {
	const counts = new Map<string, CategoryCount>();
	for (const call of calls) {
		const category = categoryOf(call.display);
		const title = category === "other" ? call.display?.title || call.name : undefined;
		const key = title === undefined ? category : `other:${title}`;
		const amount = call.display?.kind === "file_change" ? Math.max(1, call.display.files.length) : 1;
		const existing = counts.get(key);
		if (existing) existing.count += amount;
		else counts.set(key, { category, title, count: amount });
	}
	return [...counts.values()];
}

/** All tool calls of a turn (top level), in order. */
export function turnCalls(turn: Turn): ToolCallBlock[] {
	return turn.items.flatMap((item) => item.blocks.filter(isToolCall));
}

/** Files the turn changed, with the latest diff per path (nested calls included). */
export function turnChanges(turn: Turn, tools: Record<string, ToolCallState>): FileDiff[] {
	const byPath = new Map<string, string[]>();
	const children = childrenByParent(tools);
	const visit = (toolCallId: string) => {
		const tool = tools[toolCallId];
		if (tool?.status === "done")
			for (const diff of tool.diffs ?? []) {
				const list = byPath.get(diff.path);
				if (list) list.push(diff.diff);
				else byPath.set(diff.path, [diff.diff]);
			}
		for (const child of children.get(toolCallId) ?? []) visit(child.toolCallId);
	};
	for (const call of turnCalls(turn)) visit(call.toolCallId);
	return [...byPath].map(([path, diffs]) => ({ path, diff: diffs.join("\n") }));
}

export interface TurnTiming {
	/** Start of the turn: the user message, else the first request. */
	startedAt: number;
	/** End of the last message, when known. */
	endedAt?: number;
	/** Output tokens per second over the messages that report both. */
	tokensPerSecond?: number;
}

export function turnTiming(turn: Turn): TurnTiming {
	const startedAt = turn.user?.timestamp ?? turn.items[0]?.timestamp ?? Date.now();
	const last = turn.items.at(-1);
	let tokens = 0;
	let ms = 0;
	for (const item of turn.items) {
		if (item.generationMs && item.generationMs > 0 && item.usage) {
			tokens += item.usage.output;
			ms += item.generationMs;
		}
	}
	return {
		startedAt,
		endedAt: turn.live ? undefined : last?.completedAt,
		tokensPerSecond: ms > 0 && tokens > 0 ? (tokens / ms) * 1000 : undefined,
	};
}

/** Whether the last transcript row already renders a live indicator (streaming thought or active tool). */
export function hasActiveTail(rows: readonly TranscriptRow[], tools: Record<string, ToolCallState>): boolean {
	const last = rows.at(-1);
	const segment =
		last?.kind === "segment" ? last.segment : last?.kind === "turnHeader" && last.open ? last.group.at(-1) : undefined;
	if (!segment) return false;
	if (segment.type === "thinking") return segment.streaming;
	if (segment.type === "tools") {
		const tail = segment.steps.at(-1);
		if (tail?.type === "thinking" && tail.streaming) return true;
		return segment.calls.some((call) => {
			const status = tools[call.toolCallId]?.status;
			return status === undefined || status === "pending" || status === "running";
		});
	}
	return false;
}
