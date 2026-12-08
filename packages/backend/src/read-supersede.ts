import type { ContextEvent, ExtensionFactory, ReadToolDetails } from "@earendil-works/pi-coding-agent";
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
	cwd = process.cwd(),
): AgentMessage[] | undefined {
	const calls = extractReadCalls(messages, cwd);
	if (calls.size === 0) return undefined;

	const completePaths = new Set<string>();
	const seenRanges = new Set<string>();
	let result: AgentMessage[] | undefined;

	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (!msg || typeof msg !== "object") continue;
		const tr = msg as {
			role?: unknown;
			toolName?: unknown;
			toolCallId?: unknown;
			isError?: unknown;
			details?: unknown;
		};
		if (tr.role !== "toolResult" || tr.toolName !== "read" || tr.isError) continue;
		if (typeof tr.toolCallId !== "string") continue;
		const info = calls.get(tr.toolCallId);
		if (!info) continue;

		const rangeKey = `${info.normPath}\0${info.offset ?? ""}\0${info.limit ?? ""}`;
		if (completePaths.has(info.normPath) || seenRanges.has(rangeKey)) {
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

	return result;
}

export function createReadSupersedeExtension(): ExtensionFactory {
	return (pi) => {
		pi.on("context", (event, ctx) => {
			const messages = pruneSupersededReadResults(event.messages, ctx.cwd);
			return messages ? { messages } : undefined;
		});
	};
}
