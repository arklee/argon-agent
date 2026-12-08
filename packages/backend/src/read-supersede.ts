import {
	type ContextEvent,
	type ExtensionContext,
	type ExtensionFactory,
	estimateTokens,
	type ReadToolDetails,
} from "@earendil-works/pi-coding-agent";
import { resolveToolPath } from "./tool-path.ts";

type AgentMessage = ContextEvent["messages"][number];

interface ReadCallInfo {
	rawPath: string;
	normPath: string;
	offset?: number;
	limit?: number;
}

function extractReadCalls(messages: readonly AgentMessage[], cwd: string): Map<string, ReadCallInfo> {
	const calls = new Map<string, ReadCallInfo>();
	for (const msg of messages) {
		if (!msg || typeof msg !== "object" || (msg as { role?: unknown }).role !== "assistant") continue;
		const content = (msg as { content?: unknown }).content;
		if (!Array.isArray(content)) continue;
		for (const block of content) {
			if (!block || typeof block !== "object") continue;
			const b = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
			if (b.type !== "toolCall" || b.name !== "read" || typeof b.id !== "string") continue;
			const args = b.arguments as { path?: unknown; offset?: unknown; limit?: unknown } | undefined;
			if (typeof args?.path !== "string" || !args.path.trim()) continue;
			calls.set(b.id, {
				rawPath: args.path,
				normPath: resolveToolPath(args.path, cwd),
				offset: typeof args.offset === "number" ? args.offset : undefined,
				limit: typeof args.limit === "number" ? args.limit : undefined,
			});
		}
	}
	return calls;
}

/**
 * Prune earlier `read` tool results that are superseded by a later complete read of the same file
 * or a later read of the exact same `(path, offset, limit)` range.
 * Returns `undefined` when nothing was superseded.
 */
export function pruneSupersededReadResults(
	messages: readonly AgentMessage[],
	options: {
		cwd?: string;
		pruned?: ReadonlySet<string>;
		now?: number;
		suffixTokenLimit?: number;
		idleFlushMs?: number;
		estimate?: typeof estimateTokens;
	} = {},
): { messages: AgentMessage[] | undefined; newlyPruned: string[] } {
	const {
		cwd = process.cwd(),
		pruned = new Set(),
		now = Date.now(),
		suffixTokenLimit = 8000,
		idleFlushMs = 90 * 60_000,
		estimate = estimateTokens,
	} = options;
	const calls = extractReadCalls(messages, cwd);
	const lastAssistant = messages.findLast((msg) => msg.role === "assistant");
	const idle =
		lastAssistant !== undefined &&
		typeof lastAssistant.timestamp === "number" &&
		now - lastAssistant.timestamp > idleFlushMs;
	const newlyPruned: string[] = [];
	let suffixTokens = 0;

	const completePaths = new Set<string>();
	const seenRanges = new Set<string>();
	let result: AgentMessage[] | undefined;

	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (!msg || typeof msg !== "object") continue;
		const tokensAfter = suffixTokens;
		suffixTokens += estimate(msg);
		const tr = msg as {
			role?: unknown;
			toolName?: unknown;
			toolCallId?: unknown;
			isError?: unknown;
			details?: unknown;
		};
		if (tr.role !== "toolResult" || tr.toolName !== "read") continue;
		if (typeof tr.toolCallId !== "string") continue;
		const info = calls.get(tr.toolCallId);
		if (pruned.has(tr.toolCallId)) {
			if (!result) result = [...messages];
			result[i] = {
				...msg,
				content: [{ type: "text", text: `[Superseded by a later read of ${info?.rawPath ?? "file"}]` }],
			} as AgentMessage;
			// Its content is gone, so it cannot supersede earlier reads either.
			continue;
		}
		if (!info || tr.isError) continue;

		const rangeKey = `${info.normPath}\0${info.offset ?? ""}\0${info.limit ?? ""}`;
		if (completePaths.has(info.normPath) || seenRanges.has(rangeKey)) {
			if (!idle && tokensAfter > suffixTokenLimit) continue;
			newlyPruned.push(tr.toolCallId);
			if (!result) result = [...messages];
			result[i] = {
				...(msg as object),
				content: [{ type: "text", text: `[Superseded by a later read of ${info.rawPath}]` }],
			} as AgentMessage;
			continue;
		}

		seenRanges.add(rangeKey);
		const details = tr.details as ReadToolDetails | undefined;
		const isComplete =
			(info.offset === undefined || info.offset <= 1) &&
			info.limit === undefined &&
			!details?.truncation?.truncated &&
			!details?.imageUnsupportedByModel;
		if (isComplete) {
			completePaths.add(info.normPath);
		}
	}

	return { messages: result, newlyPruned };
}

export function createReadSupersedeExtension(): ExtensionFactory {
	return (pi) => {
		const pruned = new Set<string>();
		let pending: string[] = [];
		const rebuild = (_event: unknown, ctx: ExtensionContext) => {
			pruned.clear();
			pending = [];
			for (const entry of ctx.sessionManager.getBranch()) {
				if (entry.type !== "custom" || entry.customType !== "argon.read_supersede") continue;
				const data = entry.data as { toolCallIds?: unknown } | null;
				if (Array.isArray(data?.toolCallIds) && data.toolCallIds.every((id: unknown) => typeof id === "string")) {
					for (const id of data.toolCallIds) pruned.add(id);
				}
			}
		};
		pi.on("session_start", rebuild);
		pi.on("session_tree", rebuild);
		pi.on("context", (event, ctx) => {
			const result = pruneSupersededReadResults(event.messages, { cwd: ctx.cwd, pruned });
			for (const id of result.newlyPruned) pruned.add(id);
			pending.push(...result.newlyPruned);
			return result.messages ? { messages: result.messages } : undefined;
		});
		const flush = () => {
			if (!pending.length) return;
			pi.appendEntry("argon.read_supersede", { toolCallIds: pending });
			pending = [];
		};
		pi.on("turn_end", flush);
		pi.on("agent_end", flush);
	};
}
