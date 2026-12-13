/**
 * The only place that maps pi SDK types to Argon wire types. Keep pi types out of everything
 * else that leaves the backend, so a pi upgrade stays contained here and in the session adapter.
 */

import type {
	AssistantBlock,
	FileDiff,
	SessionEvent,
	ToolDisplay,
	TranscriptItem,
	TurnDiff,
	UsageInfo,
} from "@argon/shared";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { resultDiff } from "./diff-preview.ts";
import { NestedReadIndex } from "./nested-reads.ts";
import type { SubagentToolDetails } from "./subagent/runner.ts";
import { agentDisplayFromResult, describeToolCall, subagentDisplayFromResult } from "./tool-display.ts";

// pi's AgentMessage is a wide union (with declaration-merged custom roles). We read it
// structurally so this file does not depend on pi-agent-core's module augmentation.
// biome-ignore lint/suspicious/noExplicitAny: structural read of a pi union type
type AnyMessage = any;

type ContentPart = { type: string; text?: string; data?: string; mimeType?: string };

export function contentToText(content: string | ContentPart[] | undefined): { text: string; imageCount: number } {
	if (content === undefined) return { text: "", imageCount: 0 };
	if (typeof content === "string") return { text: content, imageCount: 0 };
	let text = "";
	let imageCount = 0;
	for (const part of content) {
		if (part.type === "text" && part.text) text += (text ? "\n" : "") + part.text;
		else if (part.type === "image") imageCount++;
	}
	return { text, imageCount };
}

export function toUsage(usage: AnyMessage): UsageInfo | undefined {
	if (!usage) return undefined;
	return {
		input: usage.input ?? 0,
		output: usage.output ?? 0,
		cacheRead: usage.cacheRead ?? 0,
		cacheWrite: usage.cacheWrite ?? 0,
		totalTokens: usage.totalTokens ?? 0,
		costTotal: usage.cost?.total ?? 0,
	};
}

function compactionContent(details: unknown, summary: string): { remoteCheckpoint: true } | { text: string } {
	return typeof details === "object" &&
		details !== null &&
		"kind" in details &&
		details.kind === "pi-codex-remote-compaction"
		? { remoteCheckpoint: true }
		: { text: summary };
}

export const MESSAGE_TIMING_ENTRY = "argon.message_timing";
export const TOOL_SOURCES_ENTRY = "argon.tool_sources";

export interface ToolSources {
	toolCallId: string;
	toolName: string;
	calls: { id: string; name: string; source: string }[];
}

/** pi keeps the original installation string, which can contain credentials. Only
 * public package names and repository paths (optionally pinned with @ref) may
 * become renderer identities. Never strip credentials to invent a different identity. */
export function isPackageSource(source: unknown): source is string {
	if (typeof source !== "string") return false;
	if (source.startsWith("npm:"))
		return /^npm:(?:@[a-z0-9-][a-z0-9._~-]*\/)?[a-z0-9-][a-z0-9._~-]*(?:@[a-z0-9*~^][a-z0-9.+*_-]*)?$/i.test(source);
	if (!source.startsWith("git:")) return false;
	const repo = source.startsWith("git://") ? source : source.slice(4);
	// Only the fixed git@host: SCP shorthand can have an @ before the repository path.
	const path = repo.replace(/^(?:(?:https?|ssh|git):\/\/|git@[\w.-]+:|(?:github|gitlab|bitbucket):)/i, "");
	return /^[a-z0-9.-]+(?::\d+)?(?:\/[\w.~+-]+)+(?:@[\w.+/-]+)?\/?$/i.test(path);
}

export function toolSourceHint(source: string | undefined): string | undefined {
	if (!source) return undefined;
	if (/^\s*(npm|git):/i.test(source)) return isPackageSource(source) ? source : undefined;
	if (source.includes("://") || /^\s*github:/i.test(source))
		return isPackageSource(`git:${source}`) ? source : undefined;
	return source;
}

export interface MessageTiming {
	completedAt: number;
	generationMs?: number;
}

function readMessageTiming(data: unknown): (MessageTiming & { messageEntryId: string }) | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const value = data as Record<string, unknown>;
	if (
		typeof value.messageEntryId !== "string" ||
		!value.messageEntryId ||
		typeof value.completedAt !== "number" ||
		!Number.isFinite(value.completedAt) ||
		value.completedAt < 0 ||
		(value.generationMs !== undefined &&
			(typeof value.generationMs !== "number" || !Number.isFinite(value.generationMs) || value.generationMs < 0))
	)
		return undefined;
	return {
		messageEntryId: value.messageEntryId,
		completedAt: value.completedAt,
		...(value.generationMs === undefined ? {} : { generationMs: value.generationMs as number }),
	};
}

type ToolSourceResolver = (name: string, toolCallId: string) => string | undefined;

export function toAssistantBlocks(
	content: AnyMessage[],
	streaming = false,
	resolveToolSource?: ToolSourceResolver,
): AssistantBlock[] {
	const blocks: AssistantBlock[] = [];
	for (const part of content ?? []) {
		if (part.type === "text") blocks.push({ type: "text", text: part.text ?? "" });
		else if (part.type === "thinking")
			blocks.push({ type: "thinking", text: part.thinking ?? "", redacted: part.redacted || undefined });
		else if (part.type === "toolCall") {
			const name: string = part.name;
			const args: unknown = part.arguments ?? {};
			const block: AssistantBlock = { type: "toolCall", toolCallId: part.id, name, args };
			if (!streaming) {
				block.display = describeToolCall(name, args);
				const source = toolSourceHint(resolveToolSource?.(name, part.id));
				if (source !== undefined) block.source = source;
			}
			blocks.push(block);
		}
	}
	return blocks;
}

/**
 * Convert one pi message into a transcript item. Tool results return `undefined`: they are folded
 * into tool state (see `toolResultOutput`), not shown as standalone items.
 */
/** A background-subagent notice (`argon.subagent_notice`), live or replayed from history. */
function subagentNoticeItem(
	id: string,
	content: ContentPart[] | string,
	details: unknown,
	timestamp: number,
): TranscriptItem | undefined {
	const info = (details as { subagent?: unknown } | undefined)?.subagent;
	if (!info || typeof info !== "object") return undefined;
	const notice = info as { event?: unknown; subagentIds?: unknown; held?: unknown };
	if (
		(notice.event !== "started" && notice.event !== "results") ||
		!Array.isArray(notice.subagentIds) ||
		!notice.subagentIds.every((value) => typeof value === "string")
	)
		return undefined;
	const { text } = contentToText(content);
	return {
		kind: "notice",
		id,
		variant: "subagent",
		title: "Subagent",
		text,
		timestamp,
		subagent: {
			event: notice.event,
			subagentIds: notice.subagentIds as string[],
			...(notice.held === true ? { held: true } : {}),
		},
	};
}

export function messageToItem(
	message: AnyMessage,
	id: string,
	streaming = false,
	resolveToolSource?: ToolSourceResolver,
	timing?: MessageTiming,
): TranscriptItem | undefined {
	const timestamp = typeof message.timestamp === "number" ? message.timestamp : Date.now();
	switch (message.role) {
		case "user": {
			const { text, imageCount } = contentToText(message.content);
			return { kind: "user", id, text, imageCount, timestamp };
		}
		case "assistant":
			return {
				kind: "assistant",
				id,
				blocks: toAssistantBlocks(message.content, streaming, resolveToolSource),
				provider: message.provider,
				model: message.model,
				stopReason: message.stopReason,
				errorMessage: message.errorMessage,
				usage: toUsage(message.usage),
				streaming,
				timestamp,
				...timing,
			};
		case "toolResult":
			return undefined;
		case "bashExecution":
			return {
				kind: "notice",
				id,
				variant: "bash",
				title: `$ ${message.command}`,
				text: message.output,
				timestamp,
			};
		case "compactionSummary":
			return {
				kind: "notice",
				id,
				variant: "compaction",
				title: "Context compacted",
				...compactionContent(message.details, message.summary),
				timestamp,
			};
		case "branchSummary":
			return {
				kind: "notice",
				id,
				variant: "branchSummary",
				title: "Branch summary",
				text: message.summary,
				timestamp,
			};
		case "custom": {
			if (message.display === false) return undefined;
			if (message.customType === "argon.subagent_notice")
				return subagentNoticeItem(id, message.content, message.details, timestamp);
			const { text } = contentToText(message.content);
			return { kind: "notice", id, variant: "custom", title: message.customType ?? "Extension", text, timestamp };
		}
		default:
			return undefined;
	}
}

export function toolResultOutput(result: AnyMessage): { output: string; imageCount: number } {
	// Tool execution results carry `content` like tool result messages.
	const { text, imageCount } = contentToText(result?.content);
	return { output: text, imageCount };
}

/** Only VM entry calls report a full waiting set. An empty set ends the wait. */
export function vmWaitingNamespaces(name: string, result: AnyMessage): string[] | undefined {
	if (name !== "exec" && name !== "run_code" && name !== "wait") return undefined;
	const names = result?.details?.waitingNamespaces;
	return Array.isArray(names) && names.every((value) => typeof value === "string" && value.length > 0)
		? names
		: undefined;
}

export interface SubagentMentionDetails extends SubagentToolDetails {
	mention: { id: string; target: string; text: string; timestamp: number; resume?: string };
}

/** Identical item identities for live events and persisted branch projection. */
export function subagentMentionItems(details: SubagentMentionDetails): TranscriptItem[] {
	const { id, target, text, timestamp } = details.mention;
	return [
		{ kind: "user", id: `${id}:user`, text: `@${target} ${text}`, imageCount: 0, timestamp },
		{
			kind: "assistant",
			id: `${id}:assistant`,
			timestamp,
			streaming: false,
			blocks: [
				{
					type: "toolCall",
					toolCallId: id,
					name: "subagent",
					args: {
						agent: details.results[0]?.agent ?? target,
						task: text,
						...(details.mention.resume ? { resume: details.mention.resume } : {}),
					},
					display: subagentDisplayFromResult({ details }),
				},
			],
		},
	];
}

export interface HistoryProjection {
	turnDiffs: TurnDiff[];
	nestedToolEvents: Extract<SessionEvent, { type: "tool_started" | "tool_ended" }>[];
	/** Calls the user denied (Argon's `argon.tool_blocked` entries), with the reason. */
	blockedTools: Map<string, string>;
	items: TranscriptItem[];
	toolResults: Array<{
		toolCallId: string;
		recordedSource?: string;
		isError: boolean;
		output: string;
		imageCount: number;
		durationMs?: number;
		diffs?: FileDiff[];
		display?: ToolDisplay;
	}>;
}

/** Only an unambiguous call in the referenced result can vouch for an external renderer.
 * pi stores all descendants on one toolResult, even when the parent is itself a built-in. */
function recordedToolSources(entries: SessionEntry[]): Map<string, string> {
	const sources = new Map<string, string>();
	if (!entries.some((entry) => entry.type === "custom" && entry.customType === TOOL_SOURCES_ENTRY)) return sources;
	const assistantCalls = new Map<string, string | null>();
	const calls = new Map<string, { entryId: string; toolCallId: string; toolName: string; name: string } | null>();
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "assistant") {
			for (const part of entry.message.content) {
				if (part.type === "toolCall") assistantCalls.set(part.id, assistantCalls.has(part.id) ? null : part.name);
			}
		} else if (entry.type === "message" && entry.message.role === "toolResult") {
			const { toolCallId, toolName, nestedCalls } = entry.message;
			const register = (id: string, name: string) => {
				calls.set(id, calls.has(id) ? null : { entryId: entry.id, toolCallId, toolName, name });
			};
			register(toolCallId, toolName);
			for (const child of nestedCalls?.calls ?? []) register(child.id, child.name);
		} else if (entry.type === "custom" && entry.customType === TOOL_SOURCES_ENTRY) {
			const data = entry.data as (Partial<ToolSources> & { messageEntryId?: string }) | undefined;
			if (!Array.isArray(data?.calls)) continue;
			for (const record of data.calls) {
				const call = calls.get(record?.id);
				if (
					!call ||
					call.entryId !== data.messageEntryId ||
					call.toolCallId !== data.toolCallId ||
					call.toolName !== data.toolName ||
					call.name !== record.name ||
					!isPackageSource(record.source)
				)
					continue;
				if (sources.has(record.id)) calls.set(record.id, null);
				else sources.set(record.id, record.source);
			}
		}
	}
	for (const id of sources.keys()) {
		const call = calls.get(id);
		if (
			!call ||
			!calls.get(call.toolCallId) ||
			assistantCalls.get(call.toolCallId) !== call.toolName ||
			(id !== call.toolCallId && assistantCalls.has(id))
		)
			sources.delete(id);
	}
	return sources;
}

/**
 * Build the UI history from the active branch of the session tree. This is the full branch
 * (including entries before a compaction), not the model's possibly compacted context.
 */
export function projectHistory(entries: SessionEntry[], resolveToolSource?: ToolSourceResolver): HistoryProjection {
	const turnDiffs: TurnDiff[] = [];
	const nestedToolEvents: HistoryProjection["nestedToolEvents"] = [];
	const items: TranscriptItem[] = [];
	const toolResults: HistoryProjection["toolResults"] = [];
	const blockedTools = new Map<string, string>();
	const callArgs = new Map<string, unknown>();
	const timings = new Map<string, MessageTiming>();
	const reads = new NestedReadIndex();
	const sources = recordedToolSources(entries);
	const sourceFor: ToolSourceResolver = (name, id) => sources.get(id) ?? resolveToolSource?.(name, id);
	for (const entry of entries) {
		reads.add(entry);
		if (entry.type === "custom" && entry.customType === MESSAGE_TIMING_ENTRY) {
			const timing = readMessageTiming(entry.data);
			if (timing) {
				const { messageEntryId, ...fields } = timing;
				timings.set(messageEntryId, fields);
			}
		}
		if (entry.type === "message" && entry.message.role === "assistant")
			for (const block of entry.message.content) if (block.type === "toolCall") callArgs.set(block.id, block.arguments);
	}
	for (const entry of entries) {
		const parsed = Date.parse(entry.timestamp);
		const timestamp = Number.isNaN(parsed) ? Date.now() : parsed;
		switch (entry.type) {
			case "message": {
				const message = entry.message;
				if (message.role === "toolResult") {
					const { output, imageCount } = toolResultOutput(message);
					const recordedSource = sources.get(message.toolCallId);
					toolResults.push({
						toolCallId: message.toolCallId,
						...(recordedSource ? { recordedSource } : {}),
						isError: Boolean(message.isError),
						output,
						imageCount,
						durationMs: message.durationMs,
						diffs: resultDiff(message, callArgs.get(message.toolCallId)),
						display:
							agentDisplayFromResult(message.toolName, callArgs.get(message.toolCallId), message) ??
							subagentDisplayFromResult(message),
					});
					const outputs = reads.resolve(entry.id, message.toolCallId, output);
					for (const record of message.nestedCalls?.calls ?? []) {
						const childSource = sources.get(record.id);
						const diff = (message.details as { argonNestedDiffs?: Record<string, unknown> } | undefined)
							?.argonNestedDiffs?.[record.id];
						nestedToolEvents.push(
							{
								type: "tool_started",
								toolCallId: record.id,
								parentToolCallId: message.toolCallId,
								name: record.name,
								args: record.arguments,
								display: describeToolCall(record.name, record.arguments),
								source: toolSourceHint(sourceFor(record.name, record.id)),
								...(childSource ? { recordedSource: childSource } : {}),
							},
							{
								type: "tool_ended",
								toolCallId: record.id,
								...(childSource ? { recordedSource: childSource } : {}),
								isError: record.status !== "ok",
								imageCount: 0,
								// Only nested reads keep their text; other successful calls have no output to restore.
								output:
									record.status === "unfinished"
										? "Unfinished: still running when the calling tool finished"
										: record.name === "read" && record.status === "ok"
											? (outputs?.get(record.id) ?? "")
											: (record.error ?? ""),
								durationMs: record.durationMs,
								diffs: resultDiff({ details: typeof diff === "string" ? { diff } : { diffs: diff } }, record.arguments),
							},
						);
					}
					break;
				}
				const item = messageToItem(message, entry.id, false, sourceFor, timings.get(entry.id));
				if (item) items.push(item);
				break;
			}
			case "compaction":
				items.push({
					kind: "notice",
					id: entry.id,
					variant: "compaction",
					title: "Context compacted",
					usage: toUsage(entry.usage),
					...compactionContent(entry.details, entry.summary),
					timestamp,
				});
				break;
			case "branch_summary":
				items.push({
					kind: "notice",
					id: entry.id,
					variant: "branchSummary",
					title: "Branch summary",
					usage: toUsage(entry.usage),
					text: entry.summary,
					timestamp,
				});
				break;
			case "custom": {
				if (entry.customType === "argon.turn_diff") {
					const data = entry.data as TurnDiff | undefined;
					if (data && typeof data.id === "string" && Array.isArray(data.toolCallIds) && Array.isArray(data.files))
						turnDiffs.push(data);
					break;
				}
				if (entry.customType !== "argon.tool_blocked") break;
				const data = entry.data as { toolCallId?: unknown; reason?: unknown } | undefined;
				if (typeof data?.toolCallId === "string") {
					blockedTools.set(data.toolCallId, typeof data.reason === "string" ? data.reason : "Denied by user");
				}
				break;
			}
			case "custom_message": {
				if (entry.customType === "argon.subagent_notice") {
					const item = subagentNoticeItem(entry.id, entry.content as ContentPart[] | string, entry.details, timestamp);
					if (item) items.push(item);
					break;
				}
				if (entry.customType === "argon.subagent_mention") {
					const details = entry.details as SubagentMentionDetails;
					if (!details?.mention || !Array.isArray(details.results)) break;
					items.push(...subagentMentionItems(details));
					const { text: output, imageCount } = contentToText(entry.content as ContentPart[] | string);
					toolResults.push({
						toolCallId: details.mention.id,
						output,
						imageCount,
						isError: details.results.some((r) => r.status !== "done"),
						display: subagentDisplayFromResult({ details }),
					});
					break;
				}
				if (!entry.display) break;
				const { text } = contentToText(entry.content as ContentPart[] | string);
				items.push({ kind: "notice", id: entry.id, variant: "custom", title: entry.customType, text, timestamp });
				break;
			}
			default:
				break;
		}
	}
	return { items, toolResults, nestedToolEvents, blockedTools, turnDiffs };
}
