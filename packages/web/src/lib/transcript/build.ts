import type { FileDiff, ToolDisplay, TranscriptItem, TurnDiff } from "@argon/shared";
import { childToolsOf, displayFor } from "@/tools/registry";
import type {
	AssistantItem,
	BuildOptions,
	CallRef,
	CategoryCount,
	Group,
	Segment,
	Step,
	ToolCategory,
	Tools,
	Turn,
	TurnEntry,
	UserItem,
} from "./types";

/** Builds transcript turns and standalone items from the authoritative item stream. */
export function buildSegments(items: readonly TranscriptItem[], tools: Tools, options: BuildOptions): Segment[] {
	const segments: Segment[] = [];
	let user: UserItem | undefined;
	let index = 0;
	while (index < items.length) {
		const item = items[index];
		if (!item) break;
		if (item.kind !== "assistant") {
			if (item.kind === "user") user = item;
			segments.push({ type: "item", item });
			index++;
			continue;
		}
		const turnItems: AssistantItem[] = [];
		while (items[index]?.kind === "assistant") turnItems.push(items[index++] as AssistantItem);
		segments.push({
			type: "turn",
			turn: buildTurn(turnItems, user, tools, options, options.running && index === items.length),
		});
	}
	return segments;
}

function buildTurn(
	items: AssistantItem[],
	user: UserItem | undefined,
	tools: Tools,
	options: BuildOptions,
	running: boolean,
): Turn {
	const last = items.at(-1)!;
	const lastToolIndex = last.blocks.findLastIndex((block) => block.type === "toolCall");
	const status = running
		? "running"
		: last.stopReason === "aborted"
			? "stopped"
			: last.errorMessage || last.stopReason === "error"
				? "failed"
				: "done";
	const entries: TurnEntry[] = [];
	let steps: Step[] = [];
	/**
	 * The group's key: the assistant block its first step came from. Not the first step's own key: a codemode
	 * script is replaced by its calls once they arrive, and a key that changed then would remount the row.
	 */
	let groupKey = "";
	let blockKey = "";
	/** Groups already cut from the current block (a pinned call amid a script's calls splits it). */
	let blockGroups = 0;
	const push = (step: Step) => {
		if (!steps.length) groupKey = blockGroups ? `${blockKey}#${blockGroups}` : blockKey;
		steps.push(step);
	};
	const flush = () => {
		if (!steps.length) return;
		const group: Group = {
			key: groupKey,
			steps,
			live: false,
			summary: summarizeGroup(steps, tools, false),
		};
		entries.push({ type: "group", group });
		if (groupKey.split("#")[0] === blockKey) blockGroups++;
		steps = [];
	};
	/** Call steps and pinned entries made so far: a script line counts the ones its calls produced. */
	let produced = 0;
	const appendCall = (call: CallRef) => {
		const children = call.display.kind === "script" ? childToolsOf(tools, call.toolCallId) : [];
		if (children.length) {
			const before = produced;
			for (const child of children)
				appendCall({
					toolCallId: child.toolCallId,
					name: child.name,
					args: child.args,
					display: displayFor(child.name, child.args, child.display),
					source: child.source,
				});
			const count = produced - before;
			const script = tools[call.toolCallId];
			// The server being awaited has no nested tool row until it connects.
			if (
				count > 1 ||
				script?.status === "error" ||
				script?.status === "blocked" ||
				script?.waitingNamespaces?.length
			) {
				push({ type: "script", key: `script:${call.toolCallId}`, call, count });
			}
			return;
		}
		produced++;
		if (options.isPinned(call, tools)) {
			flush();
			entries.push({ type: "pinned", key: `pinned:${call.toolCallId}`, call });
			return;
		}
		push({ type: "call", key: `call:${call.toolCallId}`, call });
	};
	for (const item of items) {
		for (let blockIndex = 0; blockIndex < item.blocks.length; blockIndex++) {
			const block = item.blocks[blockIndex];
			if (!block) continue;
			if (block.type === "thinking" && (block.redacted || !block.text.trim())) continue;
			if (block.type === "text" && !block.text.trim()) continue;
			const key = `${item.id}:${blockIndex}`;
			if (key !== blockKey) {
				blockKey = key;
				blockGroups = 0;
			}
			const streaming = item.streaming && blockIndex === item.blocks.length - 1;
			if (block.type === "text") {
				flush();
				entries.push({
					type: "reply",
					key,
					text: block.text,
					streaming,
					final: status === "done" && item === last && blockIndex > lastToolIndex,
				});
			} else if (block.type === "thinking") {
				push({ type: "thought", key, text: block.text, streaming });
			} else {
				const tool = tools[block.toolCallId];
				appendCall({
					toolCallId: block.toolCallId,
					name: block.name,
					args: tool?.args ?? block.args,
					argsText: block.argsText,
					display: displayFor(block.name, tool?.args ?? block.args, block.display ?? tool?.display, block.argsText),
					source: block.source ?? tool?.source,
				});
			}
		}
	}
	flush();
	const lastEntry = entries.at(-1);
	if (lastEntry?.type === "group" && running) {
		const lastGroup = lastEntry;
		lastGroup.group.live = true;
		lastGroup.group.summary = summarizeGroup(lastGroup.group.steps, tools, true);
	}
	let endedAt: number | undefined;
	let tokens = 0;
	let ms = 0;
	for (const item of items)
		if (item.generationMs && item.generationMs > 0 && item.usage) {
			tokens += item.usage.output;
			ms += item.generationMs;
		}
	if (status !== "running") endedAt = last.completedAt;
	return {
		id: items[0]!.id,
		...(user ? { user } : {}),
		items,
		entries,
		status,
		...(status === "failed" ? { errorMessage: last.errorMessage ?? last.stopReason } : {}),
		startedAt: user?.timestamp ?? items[0]!.timestamp,
		...(endedAt === undefined ? {} : { endedAt }),
		...(ms > 0 && tokens > 0 ? { tokensPerSecond: (tokens / ms) * 1000 } : {}),
	};
}

function summarizeGroup(steps: readonly Step[], tools: Tools, live: boolean): Group["summary"] {
	const calls = steps
		.filter((step): step is Extract<Step, { type: "call" }> => step.type === "call")
		.map((step) => step.call);
	const failed = calls.filter((call) => ["error", "blocked"].includes(tools[call.toolCallId]?.status ?? "")).length;
	const running = calls.filter((call) => tools[call.toolCallId]?.status === "running").at(-1);
	const pending = calls
		.filter((call) => !tools[call.toolCallId] || tools[call.toolCallId]?.status === "pending")
		.at(-1);
	const tail = steps.at(-1);
	// A script still running may yet be replaced by the calls it makes: counting it would name it, then them.
	const counted = calls.filter(
		(call) =>
			call.display.kind !== "script" || !["running", "pending", undefined].includes(tools[call.toolCallId]?.status),
	);
	return {
		counts: summarizeCalls(counted),
		failed,
		...(live && (running || pending)
			? { active: { type: "call" as const, call: running ?? pending! } }
			: live && tail?.type === "thought" && tail.streaming
				? { active: { type: "thinking" as const, title: thoughtTitle(tail.text) } }
				: {}),
	};
}

/** Extracts the last bold heading from a thought. */
export function thoughtTitle(text: string): string | undefined {
	const title = [...text.matchAll(/^\s*\*\*(.+?)\*\*\s*$/gm)].at(-1)?.[1]?.trim();
	return title || undefined;
}

/** Maps a display description to its summary category. */
export function categoryOf(display: ToolDisplay): ToolCategory {
	switch (display.kind) {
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

/**
 * Counts calls by category, in the order each category first appeared. Not ranked by count: a live group's
 * title would reorder its words as counts change (docs/transcript-redesign.md).
 */
export function summarizeCalls(calls: readonly CallRef[]): CategoryCount[] {
	const counts = new Map<string, CategoryCount>();
	for (const call of calls) {
		const category = categoryOf(call.display);
		const title = category === "other" ? call.display.title || call.name : undefined;
		const key = title === undefined ? category : `other:${title}`;
		const count = call.display.kind === "file_change" ? Math.max(1, call.display.files.length) : 1;
		const old = counts.get(key);
		if (old) old.count += count;
		else counts.set(key, { category, ...(title ? { title } : {}), count });
	}
	return [...counts.values()];
}

/** Returns every call represented in a turn, including pinned entries. */
export function turnCalls(turn: Turn): CallRef[] {
	return turn.entries.flatMap((entry) =>
		entry.type === "pinned"
			? [entry.call]
			: entry.type === "group"
				? entry.group.steps.flatMap((step) => (step.type === "call" ? [step.call] : []))
				: [],
	);
}

/** Ids of a turn's calls, the calls they made, and the scripts that made them. */
function turnToolIds(turn: Turn, tools: Tools): string[] {
	const visited = new Set<string>();
	const visit = (id: string) => {
		if (visited.has(id)) return;
		visited.add(id);
		for (const child of childToolsOf(tools, id)) visit(child.toolCallId);
	};
	const calls = turnCalls(turn);
	for (const call of calls) visit(call.toolCallId);
	for (const call of calls) {
		let parentId = tools[call.toolCallId]?.parentToolCallId;
		while (parentId) {
			visit(parentId);
			parentId = tools[parentId]?.parentToolCallId;
		}
	}
	return [...visited];
}

/**
 * The backend's net diff for a turn: the one whose calls all belong to the turn and that covers every call in it
 * with a diff. Undefined for older backends and sessions, or when the two disagree about where the turn ends.
 */
export function turnDiffFor(
	turn: Turn,
	tools: Tools,
	turnDiffs: Record<string, TurnDiff> | undefined,
): TurnDiff | undefined {
	if (!turnDiffs) return undefined;
	const ids = new Set(turnToolIds(turn, tools));
	for (const diff of Object.values(turnDiffs)) {
		if (!diff.toolCallIds.length || !diff.toolCallIds.every((id) => ids.has(id))) continue;
		const covered = new Set(diff.toolCallIds);
		if ([...ids].every((id) => covered.has(id) || !tools[id]?.diffs?.length)) return diff;
	}
	return undefined;
}

/**
 * Files changed in a turn. With the backend's net diff, one diff per file from before the turn to after it;
 * otherwise (or for a file it could not diff) the calls' own diffs joined per path.
 */
export function turnChanges(turn: Turn, tools: Tools, net?: TurnDiff): FileDiff[] {
	const byPath = new Map<string, string[]>();
	for (const id of turnToolIds(turn, tools)) {
		const tool = tools[id];
		if (tool?.status !== "done") continue;
		for (const diff of tool.diffs ?? []) {
			const list = byPath.get(diff.path);
			if (list) list.push(diff.diff);
			else byPath.set(diff.path, [diff.diff]);
		}
	}
	if (net)
		return net.files.flatMap((file) => {
			const diff = file.diff ?? byPath.get(file.path)?.join("\n");
			return diff ? [{ path: file.path, diff }] : [];
		});
	return [...byPath].map(([path, diffs]) => ({ path, diff: diffs.join("\n") }));
}
