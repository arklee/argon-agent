import type {
	SessionTreeCallSummary,
	SessionTreeNestedCall,
	SessionTreeNode,
	SessionTreeNodeSummary,
	SessionTreeSnapshot,
	SessionTreeStep,
	SessionTreeStepSummary,
	SessionTreeSummary,
	UsageInfo,
} from "@argon/shared";
import type { SessionTreeNode as PiSessionTreeNode, SessionEntry } from "@earendil-works/pi-coding-agent";
import { NestedReadIndex } from "./nested-reads.ts";
import { contentToText, toUsage } from "./translate.ts";

// biome-ignore lint/suspicious/noExplicitAny: structural read of pi AgentMessage union
type AnyMessage = any;

type Projection = undefined | "summary" | { nodeId: string; entryIds: string[] };
interface VisibleRawNode {
	entry: SessionEntry;
	label?: string;
	parent?: VisibleRawNode;
	children: VisibleRawNode[];
}

// Tool `details` are shown in the tree inspector: hide secrets and inline binary data.
const SENSITIVE_KEYS =
	/^(api_?key|authorization|access_?token|refresh_?token|id_?token|bearer_?token|token|secret|client_?secret|password|x[-_]api[-_]key|proxy[-_]authorization)$/i;

function isLargeBinaryString(value: string): boolean {
	if (value.startsWith("data:image/") && value.length > 256) return true;
	if (value.length > 1024 && /^[A-Za-z0-9+/=_-]+$/.test(value)) return true;
	return false;
}

function sanitizeValue(value: unknown, seen: WeakSet<object>): unknown {
	if (value === null || value === undefined) return value;
	if (typeof value === "string") {
		return isLargeBinaryString(value) ? `[binary/image omitted: ${value.length} chars]` : value;
	}
	if (typeof value !== "object") return value;
	if (seen.has(value)) return "[Circular]";
	seen.add(value);
	if (Array.isArray(value)) {
		return value.map((item) => sanitizeValue(item, seen));
	}
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		if (SENSITIVE_KEYS.test(k) && v !== undefined) {
			out[k] = "[REDACTED]";
		} else {
			out[k] = sanitizeValue(v, seen);
		}
	}
	return out;
}

function detailsToJson(details: unknown): string {
	const clean = sanitizeValue(details, new WeakSet());
	try {
		return JSON.stringify(clean, null, 2) ?? "";
	} catch {
		return String(clean);
	}
}

const MAX_PREVIEW_LEN = 160;
const MAX_FULL_TEXT_LEN = 16_000;

function parseTimestamp(iso: string): number {
	const parsed = Date.parse(iso);
	return Number.isNaN(parsed) ? 0 : parsed;
}

function compactPreview(text: string, fallback = ""): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (!clean) return fallback;
	if (clean.length <= MAX_PREVIEW_LEN) return clean;
	return `${clean.slice(0, MAX_PREVIEW_LEN - 1)}…`;
}

function capFullText(text: string): string | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	if (trimmed.length <= MAX_FULL_TEXT_LEN) return trimmed;
	return `${trimmed.slice(0, MAX_FULL_TEXT_LEN)}\n… [truncated]`;
}

function isVisibleEntry(entry: SessionEntry): boolean {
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

// Both walks must tolerate a linear history deeper than the JS call stack.
function visibleTree(roots: PiSessionTreeNode[], activeLeafId: string | null, reads?: NestedReadIndex) {
	const visibleRoots: VisibleRawNode[] = [];
	const stack: { node: PiSessionTreeNode; parent?: VisibleRawNode }[] = roots.map((node) => ({ node })).reverse();
	let leaf: VisibleRawNode | undefined;
	while (stack.length) {
		const { node, parent } = stack.pop()!;
		reads?.add(node.entry);
		let nearest = parent;
		if (isVisibleEntry(node.entry)) {
			nearest = { entry: node.entry, label: node.label, parent, children: [] };
			(parent?.children ?? visibleRoots).push(nearest);
		}
		if (node.entry.id === activeLeafId) leaf = nearest;
		for (let i = node.children.length - 1; i >= 0; i--) stack.push({ node: node.children[i]!, parent: nearest });
	}
	const activeVisibleIds = new Set<string>();
	for (let current = leaf; current; current = current.parent) activeVisibleIds.add(current.entry.id);
	return { visibleRoots, activeVisibleIds, activeVisibleLeafId: leaf?.entry.id };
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

function hint(args: unknown) {
	if (!args || typeof args !== "object") return {};
	for (const [key, value] of Object.entries(args)) {
		if (typeof value !== "string" || !value.trim()) continue;
		if (SENSITIVE_KEYS.test(key) || isLargeBinaryString(value)) return {};
		const text = value.replace(/\s+/g, " ").trim();
		return { argsHint: text.length > 80 ? `${text.slice(0, 79)}…` : text };
	}
	return {};
}
function body(text: string, summary: boolean, custom = false) {
	if (!summary) {
		const fullText = capFullText(text);
		return fullText ? { fullText } : {};
	}
	if (!custom || !text.trimStart().startsWith("<subagent_notification>")) return {};
	return {
		subagentHandles: Array.from(
			text
				.trim()
				.slice(0, MAX_FULL_TEXT_LEN)
				.matchAll(/<agent [^>]*\bhandle="([^"]*)"/g),
			(m) => m[1] ?? "",
		),
	};
}
function entryToStep(
	entry: SessionEntry,
	label: string | undefined,
	summary: boolean,
	reads?: NestedReadIndex,
): SessionTreeStepSummary | SessionTreeStep {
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
						...body(text, summary),
					};
				}
				case "assistant": {
					const parts = Array.isArray(msg.content) ? (msg.content as AnyMessage[]) : [];
					const texts: string[] = [];
					const toolNames: string[] = [];
					const toolCalls: SessionTreeCallSummary[] = [];
					const thoughts: string[] = [];
					for (const part of parts) {
						if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
							texts.push(part.text);
						} else if (part?.type === "toolCall" && typeof part.name === "string") {
							toolNames.push(part.name);
							toolCalls.push({
								id: part.id,
								name: part.name,
								...(summary
									? hint(part.arguments)
									: {
											argsJson: capFullText(JSON.stringify(part.arguments ?? {}, null, 2)) ?? "{}",
											...(typeof part.argumentsError === "string" ? { argsError: part.argumentsError } : {}),
										}),
								...(typeof part.namespace === "string" ? { namespace: part.namespace } : {}),
							});
						} else if (!summary && part?.type === "thinking") {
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
					const full =
						!summary && capFullText(combined || (typeof msg.errorMessage === "string" ? msg.errorMessage : ""));
					return {
						entryId: entry.id,
						kind: "llm_call",
						timestamp,
						...(label ? { label } : {}),
						preview: compactPreview(combined, fallback),
						...(summary && (combined || msg.errorMessage) ? { hasText: true } : {}),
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
					};
				}
				case "toolResult": {
					const { text, imageCount } = contentToText(msg.content);
					const toolName = typeof msg.toolName === "string" ? msg.toolName : undefined;
					const detailsJson = !summary && msg.details != null ? capFullText(detailsToJson(msg.details)) : undefined;
					const outputs = reads?.resolve(entry.id, msg.toolCallId, text);
					const nestedCalls: SessionTreeNestedCall[] = Array.isArray(msg.nestedCalls?.calls)
						? msg.nestedCalls.calls.map(
								(call: AnyMessage): SessionTreeNestedCall => ({
									id: call.id,
									name: call.name,
									...(summary
										? hint(call.arguments)
										: call.arguments !== undefined
											? { argsJson: capFullText(JSON.stringify(call.arguments, null, 2)) }
											: {}),
									...(Number.isFinite(call.argsBytes) ? { argsBytes: call.argsBytes } : {}),
									status: call.status,
									...(call.name === "read" && call.status === "ok" && outputs?.has(call.id)
										? { output: outputs.get(call.id) }
										: {}),
									...(!summary && typeof call.error === "string" ? { error: call.error } : {}),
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
						...body(text, summary),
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
						...(!summary && body(`${cmd}\n${out}`, false)),
					};
				}
				case "compactionSummary": {
					const messageSummary = typeof msg.summary === "string" ? msg.summary : "";
					return {
						entryId: entry.id,
						kind: "compaction",
						timestamp,
						...(label ? { label } : {}),
						preview: compactPreview(messageSummary, "Context compacted"),
						...body(messageSummary, summary),
					};
				}
				case "branchSummary": {
					const messageSummary = typeof msg.summary === "string" ? msg.summary : "";
					return {
						entryId: entry.id,
						kind: "branch_summary",
						timestamp,
						...(label ? { label } : {}),
						preview: compactPreview(messageSummary, "Branch summary"),
						...body(messageSummary, summary),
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
						...body(text, summary, true),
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
				...body(entry.summary, summary),
				...(toUsage(entry.usage) ? { usage: toUsage(entry.usage) } : {}),
			};
		case "branch_summary":
			return {
				entryId: entry.id,
				kind: "branch_summary",
				timestamp,
				...(label ? { label } : {}),
				preview: compactPreview(entry.summary, "Branch summary"),
				...body(entry.summary, summary),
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
				...body(text, summary, true),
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

function sumUsage(steps: SessionTreeStepSummary[]): UsageInfo | undefined {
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
export function projectSessionTree(
	roots: PiSessionTreeNode[],
	activeLeafId: string | null,
	sessionId: string,
	mode?: { nodeId: string; entryIds: string[] },
): SessionTreeSnapshot;
export function projectSessionTree(
	roots: PiSessionTreeNode[],
	activeLeafId: string | null,
	sessionId: string,
	mode: Projection,
): SessionTreeSummary;
export function projectSessionTree(
	roots: PiSessionTreeNode[],
	activeLeafId: string | null,
	sessionId: string,
	mode?: Projection,
): SessionTreeSummary {
	const reads = mode === "summary" ? undefined : new NestedReadIndex();
	const { visibleRoots, activeVisibleIds, activeVisibleLeafId } = visibleTree(roots, activeLeafId, reads);
	const byTime = (a: VisibleRawNode, b: VisibleRawNode) => a.entry.timestamp.localeCompare(b.entry.timestamp);
	visibleRoots.sort(byTime);

	const nodes: SessionTreeNodeSummary[] = [];
	const rootIds = visibleRoots.map((root) => root.entry.id);
	const stack = visibleRoots.reverse().map((start) => ({ start, parentId: null as string | null }));

	while (stack.length) {
		const { start, parentId } = stack.pop()!;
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

		const children = cursor.children.sort(byTime);
		for (let i = children.length - 1; i >= 0; i--) stack.push({ start: children[i]!, parentId: start.entry.id });
		if (mode && mode !== "summary") {
			if (start.entry.id !== mode.nodeId) continue;
			if (
				!Array.isArray(mode.entryIds) ||
				chain.length !== mode.entryIds.length ||
				chain.some((item, i) => item.entry.id !== mode.entryIds[i])
			)
				break;
		}
		const steps = chain.map((item) => {
			const step = entryToStep(item.entry, item.label, mode === "summary", reads);
			if (mode === "summary" && step.preview.length > MAX_PREVIEW_LEN) step.preview = compactPreview(step.preview);
			return step;
		});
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

		const projected: SessionTreeNodeSummary = {
			id,
			parentId,
			childIds: children.map((child) => child.entry.id),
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
			isActiveLeaf: activeVisibleLeafId !== undefined && entryIds.includes(activeVisibleLeafId),
		};

		nodes.push(projected);
		if (typeof mode === "object") break;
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
