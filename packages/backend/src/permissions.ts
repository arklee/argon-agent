/**
 * Argon's tool permission gate, implemented as an inline pi extension (no pi patch needed).
 * pi itself never asks before running tools; Argon asks when a call leaves the sandbox policy.
 */

import type { ExtensionFactory, InlineExtension } from "@earendil-works/pi-coding-agent";

/** Built-in readers: allowed only when their target is outside the read-deny list. */
export const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);

export interface ToolCallCheck {
	toolCallId: string;
	toolName: string;
	input: unknown;
	signal: AbortSignal | undefined;
}

export type ToolCallDecision = { allow: true } | { allow: false; reason: string };

export interface PermissionHost {
	previewNestedCall?(check: ToolCallCheck): Promise<void>;
	checkNestedBoundary?(check: ToolCallCheck): string | undefined;
	checkToolCall(check: ToolCallCheck): Promise<ToolCallDecision>;
}

export function createPermissionExtension(host: PermissionHost): InlineExtension {
	const factory: ExtensionFactory = (pi) => {
		pi.on("tool_call", async (event, ctx) => {
			const check = {
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				input: event.input,
				signal: ctx.signal,
			};
			// Nested calls share the parent approval, except requests to escalate sandbox permissions.
			if (event.parentToolCallId && !isEscalatedBash(check)) {
				const violation = host.checkNestedBoundary?.(check);
				if (violation)
					return {
						block: true,
						reason: `Subagent boundary violation (${violation}). Do not rephrase and retry; report the blocker.`,
					};
				await host.previewNestedCall?.(check);
				return;
			}
			const decision = await host.checkToolCall(check);
			if (decision.allow) return undefined;
			return { block: true, reason: decision.reason };
		});
	};
	return { name: "argon-permissions", factory, hidden: true };
}

export function isEscalatedBash(check: Pick<ToolCallCheck, "toolName" | "input">): boolean {
	if (check.toolName !== "bash") return false;
	const input = check.input as { sandboxPermissions?: unknown; dangerouslyDisableSandbox?: unknown } | undefined;
	return (
		input?.sandboxPermissions === "workspace-write" ||
		input?.sandboxPermissions === "full-access" ||
		input?.dangerouslyDisableSandbox === true
	);
}

export const isUnsandboxedBash = isEscalatedBash;
