import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { resolveToolPath } from "./tool-path.ts";

export function createEditGuardState() {
	const seenPaths = new Set<string>();
	return {
		recordToolResult(toolName: string, input: Record<string, unknown>, isError: boolean, cwd = process.cwd()) {
			if (isError) return;
			if (toolName === "apply_patch" && typeof input.input === "string") {
				for (const match of input.input.matchAll(/^\*\*\* (?:Add File|Update File|Move to): (.+)$/gm)) {
					seenPaths.add(resolveToolPath(match[1]!.replace(/\r$/, ""), cwd));
				}
			}
			if ((toolName === "read" || toolName === "write") && typeof input.path === "string" && input.path.trim())
				seenPaths.add(resolveToolPath(input.path, cwd));
		},
		checkEditCall(
			input: Record<string, unknown>,
			availableTools: readonly string[],
			cwd = process.cwd(),
		): { block: boolean; reason?: string } {
			if (!availableTools.includes("read")) return { block: false };
			const rawPath = input.path;
			if (typeof rawPath !== "string" || !rawPath.trim() || seenPaths.has(resolveToolPath(rawPath, cwd)))
				return { block: false };
			return { block: true, reason: `Blocked: read "${rawPath}" with the \`read\` tool before editing it.` };
		},
		reset() {
			seenPaths.clear();
		},
	};
}

export function createEditGuardExtension(): ExtensionFactory {
	return (pi) => {
		const state = createEditGuardState();
		const rebuild = (_event: unknown, ctx: ExtensionContext) => {
			state.reset();
			const calls = new Map<string, Record<string, unknown>>();
			for (const entry of ctx.sessionManager.getBranch()) {
				if (entry.type !== "message") continue;
				const message = entry.message;
				if (message.role === "assistant") {
					for (const block of message.content) if (block.type === "toolCall") calls.set(block.id, block.arguments);
				} else if (message.role === "toolResult") {
					const input = calls.get(message.toolCallId);
					if (input) state.recordToolResult(message.toolName, input, message.isError, ctx.cwd);
				}
			}
		};
		pi.on("session_start", rebuild);
		pi.on("session_tree", rebuild);
		pi.on("tool_result", (event, ctx) => state.recordToolResult(event.toolName, event.input, event.isError, ctx.cwd));
		pi.on("tool_call", (event, ctx) => {
			if (event.toolName !== "edit") return;
			const res = state.checkEditCall(event.input, pi.getActiveTools(), ctx.cwd);
			if (res.block) return { block: true, reason: res.reason };
		});
	};
}
