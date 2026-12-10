import type {
	TrajectoryContentBlock,
	TrajectoryFork,
	TrajectoryItem,
	TrajectoryItemDetail,
	TrajectoryRecord,
	TrajectoryRequest,
	TrajectorySnapshot,
	TrajectoryTurn,
	UsageInfo,
} from "@argon/shared";
import type { SessionEntry, SessionTreeNode } from "@earendil-works/pi-coding-agent";
import {
	capFullText,
	compactPreview,
	entryToStep,
	isVisibleEntry,
	parseTimestamp,
	requestMetadata,
} from "./session-tree.ts";
import { contentToText } from "./translate.ts";

// pi's extensible message union contains extension-defined fields.
// biome-ignore lint/suspicious/noExplicitAny: pi extension messages are structural
type Message = any;
const role = (e: SessionEntry): string | undefined => (e.type === "message" ? (e.message as Message)?.role : undefined);
const visible = (e: SessionEntry) =>
	isVisibleEntry(e) || e.type === "model_change" || e.type === "thinking_level_change";
const firstLine = (s: string) => compactPreview(s.split(/\r?\n/).find((line) => line.trim()) ?? "");
const systemText = (e: SessionEntry) =>
	e.type === "model_change"
		? `model → ${e.provider}/${e.modelId}`
		: e.type === "thinking_level_change"
			? `thinking → ${e.thinkingLevel}`
			: "";
const customData = (e: SessionEntry) =>
	e.type === "custom_message" ? e : e.type === "message" && role(e) === "custom" ? (e.message as Message) : undefined;
const addUsage = (a: UsageInfo | undefined, b: UsageInfo | undefined): UsageInfo | undefined => {
	if (!b) return a;
	if (!a) return { ...b };
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		totalTokens: a.totalTokens + b.totalTokens,
		costTotal: a.costTotal + b.costTotal,
	};
};
function pathTo(byId: ReadonlyMap<string, SessionEntry>, id: string | null): SessionEntry[] {
	const path: SessionEntry[] = [];
	const seen = new Set<string>();
	while (id) {
		const e = byId.get(id);
		if (!e || seen.has(id)) break;
		seen.add(id);
		path.push(e);
		id = e.parentId;
	}
	return path.reverse();
}
function argsPreview(args: Message): string {
	// Code-mode scripts: name the tools the script calls instead of showing its first line of code.
	if (typeof args?.code === "string") {
		const names = [...new Set([...args.code.matchAll(/\btools\.([A-Za-z_$][\w$]*)\s*\(/g)].map((m) => m[1]))];
		if (names.length) return names.join(", ");
	}
	for (const key of ["path", "file_path", "command", "cmd", "pattern", "query", "url", "description", "prompt", "code"])
		if (typeof args?.[key] === "string") return firstLine(args[key]);
	return compactPreview(JSON.stringify(args ?? {}));
}
function resultsFor(branch: SessionEntry[]): Map<string, SessionEntry> {
	const results = new Map<string, SessionEntry>();
	for (const e of branch)
		if (role(e) === "toolResult") {
			const m = (e as Message).message;
			if (typeof m.toolCallId === "string") results.set(m.toolCallId, e);
		}
	return results;
}
function toolBlock(
	part: Message,
	result: SessionEntry | undefined,
	running: boolean,
): Extract<TrajectoryContentBlock, { type: "tool" }> {
	const call = {
		id: part.id as string,
		name: part.name as string,
		argsJson: capFullText(JSON.stringify(part.arguments ?? {}, null, 2)) ?? "{}",
		...(typeof part.argumentsError === "string" ? { argsError: part.argumentsError as string } : {}),
		...(typeof part.namespace === "string" ? { namespace: part.namespace as string } : {}),
	};
	if (!result) return { type: "tool", call, status: running ? "running" : "unfinished" };
	const step = entryToStep(result);
	return {
		type: "tool",
		call,
		status: step.isError ? "error" : "ok",
		resultEntryId: result.id,
		...(step.fullText ? { resultText: step.fullText } : {}),
		...(step.detailsJson ? { detailsJson: step.detailsJson } : {}),
		...(step.imageCount ? { imageCount: step.imageCount } : {}),
		...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
		...(step.nestedCalls ? { nestedCalls: step.nestedCalls } : {}),
	};
}
function requestBlocks(
	e: SessionEntry,
	results: Map<string, SessionEntry>,
	running: boolean,
): TrajectoryContentBlock[] {
	const parts = ((e as Message).message.content ?? []) as Message[];
	return parts.flatMap((part): TrajectoryContentBlock[] => {
		if (part.type === "thinking")
			return [
				{
					type: "thinking",
					text: part.redacted ? "[redacted]" : (capFullText(part.thinking ?? "") ?? ""),
					...(part.redacted ? { redacted: true } : {}),
				},
			];
		if (part.type === "text") return [{ type: "text", text: capFullText(part.text ?? "") ?? "" }];
		if (part.type === "toolCall") return [toolBlock(part, results.get(part.id), running)];
		return [];
	});
}
export function projectTrajectory(
	roots: SessionTreeNode[],
	activeLeafId: string | null,
	opts: {
		sessionId: string;
		leafId?: string;
		afterEntryId?: string;
		tailItems?: number;
		running: boolean;
		subagentToolCalls?: Map<string, string[]>;
	},
): TrajectorySnapshot {
	// A long session is one deep chain, so every walk here is iterative (recursion overflows the stack).
	const entries: SessionEntry[] = [];
	const nodes = new Map<string, SessionTreeNode>();
	const stack = [...roots].reverse();
	for (let node = stack.pop(); node; node = stack.pop()) {
		entries.push(node.entry);
		nodes.set(node.entry.id, node);
		for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
	}
	const byId = new Map(entries.map((e) => [e.id, e]));
	const leafId = opts.leafId ?? activeLeafId;
	if (leafId && !nodes.has(leafId)) throw new Error(`Unknown trajectory leaf: ${leafId}`);
	const branch = pathTo(byId, leafId);
	const branchIds = new Set(branch.map((e) => e.id));
	const results = resultsFor(branch);
	const steps = requestMetadata(entries, byId);
	const latest = (node: SessionTreeNode): SessionTreeNode => {
		let n = node;
		while (n.children.length) n = n.children.reduce((a, b) => (b.entry.timestamp > a.entry.timestamp ? b : a));
		return n;
	};
	/** Nearest visible descendants, looking through hidden entries. */
	const visibleChildren = (node: SessionTreeNode | undefined): SessionTreeNode[] => {
		const out: SessionTreeNode[] = [];
		const pending = node ? [...node.children].reverse() : [];
		for (let n = pending.pop(); n; n = pending.pop()) {
			if (visible(n.entry)) out.push(n);
			else for (let i = n.children.length - 1; i >= 0; i--) pending.push(n.children[i]!);
		}
		return out;
	};
	const forkFor = (e: SessionEntry): TrajectoryFork | undefined => {
		const node = nodes.get(e.id);
		if (!node || node.children.length === 0) return undefined;
		const children = node.children.length === 1 && visible(node.children[0]!.entry) ? [] : visibleChildren(node);
		if (children.length < 2) return undefined;
		const branches = children
			.filter((n) => !branchIds.has(n.entry.id))
			.map((n) => {
				const leaf = latest(n);
				const path = pathTo(byId, leaf.entry.id);
				const start = path.findIndex((x) => x.id === n.entry.id);
				const sub = path.slice(start).filter(visible);
				const first = sub.find((x) => role(x) === "user") ?? sub[0]!;
				const step = entryToStep(first);
				const label = sub.map((x) => nodes.get(x.id)?.label).find(Boolean);
				let turnCount = 0;
				let inTurn = false;
				for (let i = 0; i < sub.length; i++) {
					const x = sub[i]!;
					const r = role(x);
					const notice = !!customData(x) && role((sub[i + 1] as SessionEntry) ?? x) === "assistant";
					if (r === "user" || notice || !inTurn) {
						turnCount++;
						inTurn = true;
					}
					if (
						x.type === "compaction" ||
						x.type === "branch_summary" ||
						r === "compactionSummary" ||
						r === "branchSummary"
					) {
						if (i === 0) turnCount--;
						inTurn = false;
					}
				}
				return {
					leafId: leaf.entry.id,
					firstEntryId: n.entry.id,
					preview: step.preview,
					turnCount,
					updatedAt: parseTimestamp(leaf.entry.timestamp),
					...(label ? { label } : {}),
				};
			});
		return branches.length ? { atEntryId: e.id, branches } : undefined;
	};
	const names = new Map<string, string>();
	for (const e of entries)
		if (e.type === "custom" && e.customType === "argon.subagent") {
			const r = (e.data as Message)?.record;
			if (r?.id) names.set(r.id, r.handle ?? r.agent ?? r.id);
		}
	const full = branch.filter(visible);
	const lastRequest = full.findLast((e) => role(e) === "assistant")?.id;
	const build = (selected: SessionEntry[], startIndex = 0): TrajectoryItem[] => {
		const items: TrajectoryItem[] = [];
		let turn: TrajectoryTurn | undefined;
		let count = startIndex;
		let pending: TrajectoryRecord[] = [];
		let pendingAt: number | undefined;
		const open = (e: SessionEntry, opener: TrajectoryTurn["opener"]) => {
			turn = {
				type: "turn",
				id: e.id,
				index: ++count,
				opener,
				startedAt: pendingAt ?? parseTimestamp(e.timestamp),
				requestCount: 0,
				toolCallCount: 0,
				errorCount: 0,
				children: pending.map((record) => ({ type: "record" as const, record })),
			};
			pending = [];
			pendingAt = undefined;
			items.push(turn);
		};
		for (let i = 0; i < selected.length; i++) {
			const e = selected[i]!;
			const r = role(e);
			const timestamp = parseTimestamp(e.timestamp);
			const label = nodes.get(e.id)?.label;
			const fork = forkFor(e);
			const step = entryToStep(e, label);
			const custom = customData(e);
			const subagent = custom?.details?.subagent;
			const notice = custom && role(selected[i + 1] ?? e) === "assistant";
			if (e.type === "model_change" || e.type === "thinking_level_change") {
				const rec: TrajectoryRecord = {
					kind: "system",
					id: e.id,
					entryId: e.id,
					preview: systemText(e),
					...(label ? { label } : {}),
					...(fork ? { fork } : {}),
				};
				if (turn) {
					turn.children.push({ type: "record", record: rec });
					turn.endedAt = timestamp;
				} else {
					pending.push(rec);
					pendingAt ??= timestamp;
				}
				continue;
			}
			if (
				e.type === "compaction" ||
				e.type === "branch_summary" ||
				r === "compactionSummary" ||
				r === "branchSummary"
			) {
				turn = undefined;
				const type = e.type === "compaction" || r === "compactionSummary" ? "compaction" : "branch_summary";
				items.push({
					type,
					entryId: e.id,
					preview: step.preview,
					timestamp,
					...(e.type === "compaction" ? { tokensBefore: e.tokensBefore } : {}),
					...(label ? { label } : {}),
					...(fork ? { fork } : {}),
				});
				continue;
			}
			if (r === "user" || notice) {
				const content = r === "user" ? contentToText((e as Message).message.content) : undefined;
				const text = custom ? contentToText(custom.content).text : "";
				open(
					e,
					r === "user"
						? {
								kind: "user",
								entryId: e.id,
								preview: step.preview,
								...(content?.imageCount ? { imageCount: content.imageCount } : {}),
								...(label ? { label } : {}),
								...(fork ? { fork } : {}),
							}
						: {
								kind: "notice",
								entryId: e.id,
								preview: subagent
									? compactPreview((subagent.subagentIds as string[]).map((id) => names.get(id) ?? id).join(", "))
									: compactPreview(text.replace(/<[^>]*>/g, " ")),
								customType: custom.customType ?? "custom",
								...(subagent ? { subagent } : {}),
								...(label ? { label } : {}),
								...(fork ? { fork } : {}),
							},
				);
				turn!.endedAt = timestamp;
				continue;
			}
			if (r === "toolResult") {
				if (!turn) open(e, { kind: "none" });
				turn!.endedAt = timestamp;
				continue;
			}
			if (!turn) open(e, { kind: "none" });
			const t = turn!;
			t.endedAt = timestamp;
			if (r === "assistant") {
				const msg = (e as Message).message;
				const meta = steps.get(e.id);
				const req: TrajectoryRequest = {
					type: "request",
					entryId: e.id,
					index: ++t.requestCount,
					startedAt: timestamp - (step.durationMs ?? 0),
					records: [],
					...(step.model ? { model: step.model } : {}),
					...(step.usage ? { usage: step.usage } : {}),
					...(step.durationMs !== undefined ? { durationMs: step.durationMs } : {}),
					...(meta?.generationMs !== undefined ? { generationMs: meta.generationMs } : {}),
					...(meta?.headerChange ? { headerChange: meta.headerChange } : {}),
					...(step.stopReason ? { stopReason: step.stopReason } : {}),
					...(step.isError ? { isError: true } : {}),
					...(step.aborted ? { aborted: true } : {}),
					...(msg.errorMessage ? { errorPreview: firstLine(msg.errorMessage) } : {}),
					...(label ? { label } : {}),
					...(fork ? { fork } : {}),
				};
				for (const [blockIndex, p] of (msg.content as Message[]).entries()) {
					if (p.type === "text" || p.type === "thinking") {
						const text = p.type === "text" ? (p.text ?? "") : p.redacted ? "[redacted]" : (p.thinking ?? "");
						req.records.push({
							kind: p.type,
							id: `${e.id}:${blockIndex}`,
							entryId: e.id,
							blockIndex,
							preview: compactPreview(text),
							chars: text.length,
							...(p.redacted ? { redacted: true } : {}),
						});
					} else if (p.type === "toolCall") {
						const result = results.get(p.id);
						const resultStep = result ? entryToStep(result) : undefined;
						const resultFork = result ? forkFor(result) : undefined;
						const resultLabel = result ? nodes.get(result.id)?.label : undefined;
						const ids = opts.subagentToolCalls?.get(p.id);
						const rs = result ? contentToText((result as Message).message.content).text : "";
						req.records.push({
							kind: "tool",
							id: p.id,
							entryId: e.id,
							blockIndex,
							name: p.name,
							...(p.namespace ? { namespace: p.namespace } : {}),
							argsPreview: argsPreview(p.arguments),
							status: resultStep
								? resultStep.isError
									? "error"
									: "ok"
								: opts.running && e.id === lastRequest
									? "running"
									: "unfinished",
							...(firstLine(rs) ? { resultPreview: firstLine(rs) } : {}),
							...(result ? { resultEntryId: result.id } : {}),
							...(resultStep?.durationMs !== undefined
								? {
										durationMs: resultStep.durationMs,
										startedAt: parseTimestamp(result!.timestamp) - resultStep.durationMs,
									}
								: {}),
							...(resultStep?.nestedCalls?.length ? { nestedCallCount: resultStep.nestedCalls.length } : {}),
							...(resultStep?.imageCount ? { imageCount: resultStep.imageCount } : {}),
							...(ids?.length ? { subagentIds: ids } : {}),
							...(resultLabel ? { label: resultLabel } : {}),
							...(resultFork ? { fork: resultFork } : {}),
						});
						t.toolCallCount++;
						if (resultStep?.isError) t.errorCount++;
					}
				}
				t.errorCount += step.isError ? 1 : 0;
				t.usage = addUsage(t.usage, step.usage);
				t.children.push(req);
				continue;
			}
			const rec: TrajectoryRecord = {
				kind: "custom",
				id: e.id,
				entryId: e.id,
				preview: step.preview,
				...(custom?.customType ? { customType: custom.customType } : {}),
				...(label ? { label } : {}),
				...(fork ? { fork } : {}),
			};
			t.children.push({ type: "record", record: rec });
		}
		return items;
	};
	const all = build(full);
	const totals: TrajectorySnapshot["totals"] = { turns: 0, requests: 0, toolCalls: 0, errors: 0, activeMs: 0 };
	for (const item of all)
		if (item.type === "turn") {
			totals.turns++;
			totals.requests += item.requestCount;
			totals.toolCalls += item.toolCallCount;
			totals.errors += item.errorCount;
			totals.activeMs += Math.max(0, (item.endedAt ?? item.startedAt) - item.startedAt);
			totals.usage = addUsage(totals.usage, item.usage);
		}
	let branchCount = 0;
	for (const node of nodes.values()) if (visible(node.entry) && visibleChildren(node).length === 0) branchCount++;
	let items = all;
	if (opts.afterEntryId !== undefined) {
		const idx = full.findIndex((e) => e.id === opts.afterEntryId);
		if (idx < 0 && !branchIds.has(opts.afterEntryId))
			throw new Error(`Entry is not on trajectory branch: ${opts.afterEntryId}`);
		const positions = new Map(branch.map((e, i) => [e.id, i]));
		const rawIndex = positions.get(opts.afterEntryId) ?? -1;
		const selected = branch.slice(rawIndex + 1).filter(visible);
		const firstPosition = selected[0] ? (positions.get(selected[0].id) ?? branch.length) : branch.length;
		let initial = 0;
		for (const item of all) {
			const id = item.type === "turn" ? item.id : item.entryId;
			const position = positions.get(id) ?? -1;
			if (position > firstPosition) break;
			if (item.type === "turn") initial = position === firstPosition ? item.index - 1 : item.index;
		}
		const containing = all.find(
			(item) =>
				item.type === "turn" &&
				item.children.some((child) =>
					child.type === "request"
						? child.entryId === selected[0]?.id ||
							child.records.some((record) => record.kind === "tool" && record.resultEntryId === selected[0]?.id)
						: child.record.entryId === selected[0]?.id,
				),
		);
		if (containing?.type === "turn") initial = containing.index - 1;
		items = build(selected, initial);
	}
	if (opts.tailItems !== undefined) {
		const count = Math.max(0, Math.floor(opts.tailItems));
		items = count ? items.slice(-count) : [];
	}
	return {
		sessionId: opts.sessionId,
		leafId,
		isActiveBranch: leafId === activeLeafId,
		running: opts.running,
		items,
		totals,
		branchCount,
		...(opts.afterEntryId !== undefined || opts.tailItems !== undefined ? { partial: true } : {}),
	};
}
export function trajectoryItemDetail(
	entries: SessionEntry[],
	entryId: string,
	opts: { leafId?: string; activeLeafId?: string | null; running?: boolean } = {},
): TrajectoryItemDetail | null {
	const byId = new Map(entries.map((e) => [e.id, e]));
	let entry = byId.get(entryId);
	if (!entry) return null;
	// Only needed when the entry is on neither the selected nor the active branch; built lazily.
	let descendantIds: Set<string> | undefined;
	const descendants = (): Set<string> => {
		if (descendantIds) return descendantIds;
		const children = new Map<string, string[]>();
		for (const e of entries) if (e.parentId) children.set(e.parentId, [...(children.get(e.parentId) ?? []), e.id]);
		descendantIds = new Set();
		const pending = [...(children.get(entry!.id) ?? [])];
		for (let id = pending.pop(); id; id = pending.pop()) {
			descendantIds.add(id);
			pending.push(...(children.get(id) ?? []));
		}
		return descendantIds;
	};
	if (role(entry) === "toolResult") {
		const id = (entry as Message).message.toolCallId;
		entry = pathTo(byId, entry.parentId).findLast(
			(e) =>
				role(e) === "assistant" &&
				((e as Message).message.content as Message[]).some((p) => p.type === "toolCall" && p.id === id),
		);
		if (!entry) return null;
	}
	const timestamp = parseTimestamp(entry.timestamp);
	const r = role(entry);
	const step = entryToStep(entry);
	if (r === "assistant") {
		const selectedPath = pathTo(byId, opts.leafId ?? opts.activeLeafId ?? null);
		const activePath = pathTo(byId, opts.activeLeafId ?? null);
		const containsRequest = (path: SessionEntry[]) => path.some((item) => item.id === entry!.id);
		const path = containsRequest(selectedPath) ? selectedPath : containsRequest(activePath) ? activePath : undefined;
		const candidates =
			path ??
			entries
				.filter((item) => role(item) === "toolResult" && descendants().has(item.id))
				.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
		const lastRequest = path?.findLast((item) => role(item) === "assistant");
		const running = Boolean(
			opts.running &&
				path &&
				(path === activePath || selectedPath.at(-1)?.id === activePath.at(-1)?.id) &&
				lastRequest?.id === entry.id,
		);
		return {
			entryId: entry.id,
			kind: "request",
			timestamp,
			blocks: requestBlocks(entry, resultsFor(candidates), running),
			...((entry as Message).message.errorMessage
				? { errorMessage: capFullText((entry as Message).message.errorMessage) }
				: {}),
		};
	}
	if (entry.type === "model_change" || entry.type === "thinking_level_change")
		return { entryId: entry.id, kind: "system", timestamp, text: systemText(entry) };
	const custom = customData(entry);
	const subagent = custom?.details?.subagent;
	const selectedPath = pathTo(byId, opts.leafId ?? opts.activeLeafId ?? null);
	const activePath = pathTo(byId, opts.activeLeafId ?? null);
	const path = selectedPath.some((item) => item.id === entry!.id)
		? selectedPath
		: activePath.some((item) => item.id === entry!.id)
			? activePath
			: undefined;
	const next = path
		? path.slice(path.findIndex((item) => item.id === entry!.id) + 1).find(visible)
		: entries
				.filter((item) => visible(item) && descendants().has(item.id))
				.sort((a, b) => a.timestamp.localeCompare(b.timestamp))[0];
	const notice = custom && role(next ?? entry) === "assistant";
	const kind = notice
		? "notice"
		: r === "user"
			? "user"
			: step.kind === "compaction"
				? "compaction"
				: step.kind === "branch_summary"
					? "branch_summary"
					: "custom";
	const imageCount = r === "user" ? contentToText((entry as Message).message.content).imageCount : 0;
	return {
		entryId: entry.id,
		kind,
		timestamp,
		...(step.fullText ? { text: step.fullText } : {}),
		...(custom?.customType ? { customType: custom.customType } : {}),
		...(subagent ? { subagent } : {}),
		...(imageCount ? { imageCount } : {}),
	};
}
