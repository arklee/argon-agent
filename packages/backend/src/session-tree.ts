import type {
	SessionTreeNestedCall,
	SessionTreeNode,
	SessionTreeSnapshot,
	SessionTreeStep,
	SessionTreeToolCall,
	UsageInfo,
} from "@argon/shared";
import type { SessionTreeNode as PiSessionTreeNode, SessionEntry } from "@earendil-works/pi-coding-agent";
import { previousRequest, readRequest, sanitizePayload } from "./request-records.ts";
import { contentToText, MESSAGE_TIMING_ENTRY, REQUEST_ENTRY, readMessageTiming, toUsage } from "./translate.ts";

// biome-ignore lint/suspicious/noExplicitAny: structural read of pi AgentMessage union
type AnyMessage = any;

interface VisibleRawNode {
	entry: SessionEntry;
	label?: string;
	children: VisibleRawNode[];
}

const MAX_PREVIEW_LEN = 160;
const MAX_FULL_TEXT_LEN = 16_000;

export function parseTimestamp(iso: string): number {
	const parsed = Date.parse(iso);
	return Number.isNaN(parsed) ? 0 : parsed;
}

export function compactPreview(text: string, fallback = ""): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (!clean) return fallback;
	if (clean.length <= MAX_PREVIEW_LEN) return clean;
	return `${clean.slice(0, MAX_PREVIEW_LEN - 1)}…`;
}

export function capFullText(text: string): string | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	if (trimmed.length <= MAX_FULL_TEXT_LEN) return trimmed;
	return `${trimmed.slice(0, MAX_FULL_TEXT_LEN)}\n… [truncated]`;
}

export function isVisibleEntry(entry: SessionEntry): boolean {
	switch (entry.type) {
		case "message": {
			const msg = entry.message as AnyMessage;
			if (!msg || typeof msg.role !== "string") return false;
			if (msg.role === "custom") return msg.display !== false;
			return (
				msg.role === "user" ||
				msg.role === "assistant" ||
				msg.role === "toolResult" ||
				msg.role === "bashExecution" ||
				msg.role === "compactionSummary" ||
				msg.role === "branchSummary"
			);
		}
		case "compaction":
		case "branch_summary":
			return true;
		case "custom_message":
			return entry.display !== false;
		default:
			return false;
	}
}

function flattenVisible(node: PiSessionTreeNode): VisibleRawNode[] {
	const children = node.children
		.flatMap(flattenVisible)
		.sort((a, b) => a.entry.timestamp.localeCompare(b.entry.timestamp));
	if (!isVisibleEntry(node.entry)) return children;
	return [{ entry: node.entry, label: node.label, children }];
}

function findActivePath(
	roots: PiSessionTreeNode[],
	activeLeafId: string | null,
): { activeVisibleIds: Set<string>; activeVisibleLeafId: string | null } {
	if (!activeLeafId) return { activeVisibleIds: new Set(), activeVisibleLeafId: null };
	const path: SessionEntry[] = [];
	const visit = (node: PiSessionTreeNode): boolean => {
		path.push(node.entry);
		if (node.entry.id === activeLeafId) return true;
		for (const child of node.children) {
			if (visit(child)) return true;
		}
		path.pop();
		return false;
	};
	for (const root of roots) {
		if (visit(root)) break;
	}
	const visible = path.filter(isVisibleEntry).map((entry) => entry.id);
	return {
		activeVisibleIds: new Set(visible),
		activeVisibleLeafId: visible[visible.length - 1] ?? null,
	};
}

function messageRole(entry: SessionEntry): string | undefined {
	if (entry.type !== "message") return undefined;
	return (entry.message as AnyMessage)?.role;
}

function canFoldIntoTurn(node: VisibleRawNode): boolean {
	if (node.label) return false;
	const role = messageRole(node.entry);
	return role === "assistant" || role === "toolResult";
}

export function entryToStep(entry: SessionEntry, label?: string, hasTrace = false): SessionTreeStep {
	const timestamp = parseTimestamp(entry.timestamp);
	switch (entry.type) {
		case "message": {
			const msg = entry.message as AnyMessage;
			switch (msg.role) {
				case "user": {
					const { text, imageCount } = contentToText(msg.content);
					const fallback = imageCount > 0 ? `[${imageCount} image${imageCount > 1 ? "s" : ""}]` : "(empty)";
					return {
						entryId: entry.id,
						kind: "user",
						timestamp,
						...(label ? { label } : {}),
						preview: compactPreview(text, fallback),
						...(capFullText(text) ? { fullText: capFullText(text) } : {}),
					};
				}
				case "assistant": {
					const parts = Array.isArray(msg.content) ? (msg.content as AnyMessage[]) : [];
					const texts: string[] = [];
					const toolNames: string[] = [];
					const toolCalls: SessionTreeToolCall[] = [];
					const thoughts: string[] = [];
					for (const part of parts) {
						if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
							texts.push(part.text);
						} else if (part?.type === "toolCall" && typeof part.name === "string") {
							toolNames.push(part.name);
							toolCalls.push({
								id: part.id,
								name: part.name,
								argsJson: capFullText(JSON.stringify(part.arguments ?? {}, null, 2)) ?? "{}",
								...(typeof part.argumentsError === "string" ? { argsError: part.argumentsError } : {}),
								...(typeof part.namespace === "string" ? { namespace: part.namespace } : {}),
							});
						} else if (part?.type === "thinking") {
							if (part.redacted === true) thoughts.push("[redacted]");
							else if (typeof part.thinking === "string") thoughts.push(part.thinking);
						}
					}
					const combined = texts.join("\n\n");
					const thinking = capFullText(thoughts.join("\n\n"));
					const durationMs = timestamp - msg.timestamp;
					const isError = msg.stopReason === "error" || Boolean(msg.errorMessage);
					const aborted = msg.stopReason === "aborted";
					const fallback =
						msg.errorMessage ||
						(toolNames.length > 0 ? `Tools: ${toolNames.join(", ")}` : aborted ? "Aborted" : "(no text)");
					const model =
						typeof msg.model === "string"
							? typeof msg.provider === "string" && msg.provider
								? `${msg.provider}/${msg.model}`
								: msg.model
							: undefined;
					const usage = toUsage(msg.usage);
					const full = capFullText(combined || (typeof msg.errorMessage === "string" ? msg.errorMessage : ""));
					return {
						entryId: entry.id,
						kind: "llm_call",
						timestamp,
						...(label ? { label } : {}),
						preview: compactPreview(combined, fallback),
						...(full ? { fullText: full } : {}),
						...(model ? { model } : {}),
						...(toolCalls.length > 0 ? { toolCalls } : {}),
						...(thinking ? { thinking } : {}),
						...(typeof msg.stopReason === "string" ? { stopReason: msg.stopReason } : {}),
						...(Number.isFinite(msg.timestamp) && durationMs > 0 ? { durationMs } : {}),
						...(toolNames.length > 0 ? { toolNames, toolCallCount: toolNames.length } : {}),
						...(isError ? { isError: true } : {}),
						...(aborted ? { aborted: true } : {}),
						...(usage ? { usage } : {}),
						...(hasTrace ? { hasTrace: true } : {}),
					};
				}
				case "toolResult": {
					const { text, imageCount } = contentToText(msg.content);
					const toolName = typeof msg.toolName === "string" ? msg.toolName : undefined;
					const detailsJson = msg.details != null ? capFullText(sanitizePayload(msg.details).json) : undefined;
					const nestedCalls: SessionTreeNestedCall[] = Array.isArray(msg.nestedCalls?.calls)
						? msg.nestedCalls.calls.map(
								(call: AnyMessage): SessionTreeNestedCall => ({
									id: call.id,
									name: call.name,
									...(call.arguments !== undefined
										? { argsJson: capFullText(JSON.stringify(call.arguments, null, 2)) }
										: {}),
									...(Number.isFinite(call.argsBytes) ? { argsBytes: call.argsBytes } : {}),
									status: call.status,
									...(typeof call.error === "string" ? { error: call.error } : {}),
									...(Number.isFinite(call.durationMs) ? { durationMs: call.durationMs } : {}),
								}),
							)
						: [];
					const fallback =
						imageCount > 0
							? `[${imageCount} image${imageCount > 1 ? "s" : ""}]`
							: toolName
								? `${toolName} result`
								: "(empty result)";
					return {
						entryId: entry.id,
						kind: "tool_result",
						timestamp,
						...(label ? { label } : {}),
						preview: compactPreview(text, fallback),
						...(capFullText(text) ? { fullText: capFullText(text) } : {}),
						...(toolName ? { toolNames: [toolName] } : {}),
						...(typeof msg.toolCallId === "string" ? { toolCallId: msg.toolCallId } : {}),
						...(Number.isFinite(msg.durationMs) ? { durationMs: msg.durationMs } : {}),
						...(imageCount > 0 ? { imageCount } : {}),
						...(detailsJson ? { detailsJson } : {}),
						...(nestedCalls.length > 0 ? { nestedCalls } : {}),
						...(msg.isError ? { isError: true } : {}),
					};
				}
				case "bashExecution": {
					const cmd = typeof msg.command === "string" ? `$ ${msg.command}` : "Bash";
					const out = typeof msg.output === "string" ? msg.output : "";
					return {
						entryId: entry.id,
						kind: "custom",
						timestamp,
						...(label ? { label } : {}),
						preview: compactPreview(cmd),
						...(capFullText(`${cmd}\n${out}`) ? { fullText: capFullText(`${cmd}\n${out}`) } : {}),
					};
				}
				case "compactionSummary": {
					const summary = typeof msg.summary === "string" ? msg.summary : "";
					return {
						entryId: entry.id,
						kind: "compaction",
						timestamp,
						...(label ? { label } : {}),
						preview: compactPreview(summary, "Context compacted"),
						...(capFullText(summary) ? { fullText: capFullText(summary) } : {}),
					};
				}
				case "branchSummary": {
					const summary = typeof msg.summary === "string" ? msg.summary : "";
					return {
						entryId: entry.id,
						kind: "branch_summary",
						timestamp,
						...(label ? { label } : {}),
						preview: compactPreview(summary, "Branch summary"),
						...(capFullText(summary) ? { fullText: capFullText(summary) } : {}),
					};
				}
				default: {
					const { text } = contentToText(msg.content);
					return {
						entryId: entry.id,
						kind: "custom",
						timestamp,
						...(label ? { label } : {}),
						preview: compactPreview(text, msg.customType ?? "Message"),
						...(capFullText(text) ? { fullText: capFullText(text) } : {}),
					};
				}
			}
		}
		case "compaction":
			return {
				entryId: entry.id,
				kind: "compaction",
				timestamp,
				...(label ? { label } : {}),
				preview: compactPreview(entry.summary, "Context compacted"),
				...(capFullText(entry.summary) ? { fullText: capFullText(entry.summary) } : {}),
				...(toUsage(entry.usage) ? { usage: toUsage(entry.usage) } : {}),
			};
		case "branch_summary":
			return {
				entryId: entry.id,
				kind: "branch_summary",
				timestamp,
				...(label ? { label } : {}),
				preview: compactPreview(entry.summary, "Branch summary"),
				...(capFullText(entry.summary) ? { fullText: capFullText(entry.summary) } : {}),
				...(toUsage(entry.usage) ? { usage: toUsage(entry.usage) } : {}),
			};
		case "custom_message": {
			const { text } = contentToText(entry.content as AnyMessage);
			return {
				entryId: entry.id,
				kind: "custom",
				timestamp,
				...(label ? { label } : {}),
				preview: compactPreview(text, entry.customType),
				...(capFullText(text) ? { fullText: capFullText(text) } : {}),
			};
		}
		default:
			return {
				entryId: entry.id,
				kind: "custom",
				timestamp,
				...(label ? { label } : {}),
				preview: entry.type,
			};
	}
}

function sumUsage(steps: SessionTreeStep[]): UsageInfo | undefined {
	let any = false;
	const total: UsageInfo = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		costTotal: 0,
	};
	for (const step of steps) {
		if (!step.usage) continue;
		any = true;
		total.input += step.usage.input;
		total.output += step.usage.output;
		total.cacheRead += step.usage.cacheRead;
		total.cacheWrite += step.usage.cacheWrite;
		total.totalTokens += step.usage.totalTokens;
		total.costTotal += step.usage.costTotal;
	}
	return any ? total : undefined;
}

/**
 * Project pi's raw SessionEntry tree into a UI-friendly mind-map tree:
 * - Skips metadata-only entries while preserving parent-child connectivity
 * - Keeps compaction / branch_summary as standalone milestone nodes
 * - Folds linear user -> assistant/toolResult chains into Turn nodes
 * - Always splits at branch points (children.length > 1) and labeled entries
 */
/** Per-assistant-entry request metadata read from the request record and message timing entries. */
export function requestMetadata(
	entries: readonly SessionEntry[],
	byId: ReadonlyMap<string, SessionEntry>,
): Map<string, RequestMetadata> {
	const metadata = new Map<string, RequestMetadata>();
	for (const entry of entries) {
		if (entry.type !== "custom") continue;
		if (entry.customType === REQUEST_ENTRY) {
			const record = readRequest(entry.data);
			if (!record) continue;
			const assistant = byId.get(record.messageEntryId);
			if (!assistant) continue;
			const previous = previousRequest(byId, assistant.parentId);
			metadata.set(record.messageEntryId, {
				...metadata.get(record.messageEntryId),
				hasTrace: true,
				...(!previous
					? { headerChange: "initial" as const }
					: previous.record.headerHash !== record.headerHash
						? { headerChange: "changed" as const }
						: {}),
			});
		} else if (entry.customType === MESSAGE_TIMING_ENTRY) {
			const timing = readMessageTiming(entry.data);
			if (timing?.generationMs !== undefined)
				metadata.set(timing.messageEntryId, {
					...metadata.get(timing.messageEntryId),
					generationMs: timing.generationMs,
				});
		}
	}
	return metadata;
}

export interface RequestMetadata {
	hasTrace?: boolean;
	headerChange?: "initial" | "changed";
	generationMs?: number;
}

export function projectSessionTree(
	roots: PiSessionTreeNode[],
	activeLeafId: string | null,
	sessionId: string,
): SessionTreeSnapshot {
	const entries: SessionEntry[] = [];
	const collect = (node: PiSessionTreeNode) => {
		entries.push(node.entry);
		node.children.forEach(collect);
	};
	roots.forEach(collect);
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const metadata = requestMetadata(entries, byId);
	const visibleRoots = roots.flatMap(flattenVisible).sort((a, b) => a.entry.timestamp.localeCompare(b.entry.timestamp));
	const { activeVisibleIds, activeVisibleLeafId } = findActivePath(roots, activeLeafId);

	const nodes: SessionTreeNode[] = [];
	const rootIds: string[] = [];

	const build = (start: VisibleRawNode, parentId: string | null): string => {
		const chain: VisibleRawNode[] = [start];
		let cursor = start;
		const startRole = messageRole(start.entry);
		const isMilestone =
			start.entry.type === "compaction" ||
			start.entry.type === "branch_summary" ||
			startRole === "compactionSummary" ||
			startRole === "branchSummary";
		const canFoldChain =
			!isMilestone && (startRole === "user" || startRole === "assistant" || startRole === "toolResult");

		if (canFoldChain) {
			while (cursor.children.length === 1) {
				const next = cursor.children[0];
				if (!next || !canFoldIntoTurn(next)) break;
				chain.push(next);
				cursor = next;
			}
		}

		const steps = chain.map((item) => ({ ...entryToStep(item.entry, item.label), ...metadata.get(item.entry.id) }));
		const head = chain[0]!;
		const tail = chain[chain.length - 1]!;
		const id = head.entry.id;

		const kind: SessionTreeNode["kind"] =
			start.entry.type === "compaction" || startRole === "compactionSummary"
				? "compaction"
				: start.entry.type === "branch_summary" || startRole === "branchSummary"
					? "branch_summary"
					: canFoldChain
						? "turn"
						: "entry";

		const userStep = steps.find((s) => s.kind === "user");
		const llmSteps = steps.filter((s) => s.kind === "llm_call");
		const lastLlm = llmSteps[llmSteps.length - 1];
		const firstNonUser = steps.find((s) => s.kind !== "user");
		const assistantPreview = lastLlm?.preview ?? (kind !== "turn" ? firstNonUser?.preview : undefined);
		const toolCallCount = llmSteps.reduce((sum, s) => sum + (s.toolCallCount ?? 0), 0);
		const totalUsage = sumUsage(steps);
		const entryIds = chain.map((item) => item.entry.id);
		const label = chain.find((item) => item.label)?.label;

		const projected: SessionTreeNode = {
			id,
			parentId,
			childIds: [],
			kind,
			entryIds,
			headEntryId: head.entry.id,
			tailEntryId: tail.entry.id,
			...(userStep ? { userEntryId: userStep.entryId } : {}),
			timestamp: parseTimestamp(head.entry.timestamp),
			...(label ? { label } : {}),
			...(userStep ? { userPreview: userStep.preview } : {}),
			...(assistantPreview ? { assistantPreview } : {}),
			toolCallCount,
			llmCallCount: llmSteps.length,
			...(lastLlm?.model ? { model: lastLlm.model } : {}),
			...(totalUsage ? { totalUsage } : {}),
			...(lastLlm?.isError ? { isError: true } : {}),
			...(lastLlm?.aborted ? { aborted: true } : {}),
			steps,
			isOnActivePath: entryIds.some((entryId) => activeVisibleIds.has(entryId)),
			isActiveLeaf: activeVisibleLeafId !== null && entryIds.includes(activeVisibleLeafId),
		};

		nodes.push(projected);
		for (const child of cursor.children) {
			projected.childIds.push(build(child, id));
		}
		return id;
	};

	for (const root of visibleRoots) {
		rootIds.push(build(root, null));
	}

	const branchCount = nodes.filter((node) => node.childIds.length === 0).length;
	return {
		sessionId,
		activeLeafId,
		rootIds,
		nodes,
		branchCount,
	};
}
