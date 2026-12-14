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
			const decision = await host.checkToolCall(check);
			if (decision.allow) return undefined;
			return { block: true, reason: decision.reason };
		});
	};
	return { name: "argon-permissions", factory, hidden: true };
}

/** Argument decoding only. Never use the tool name alone to establish provenance. */
export function shellCommand(toolName: string, input: unknown): string | undefined {
	const args = input as { cmd?: unknown; command?: unknown } | undefined;
	const command = toolName === "exec_command" ? args?.cmd : args?.command;
	return typeof command === "string" ? command : undefined;
}

export function isEscalatedBash(check: Pick<ToolCallCheck, "toolName" | "input">): boolean {
	if (check.toolName === "exec_command")
		return (check.input as { sandbox_permissions?: unknown } | undefined)?.sandbox_permissions === "require_escalated";
	if (check.toolName !== "bash" && check.toolName !== "powershell") return false;
	const input = check.input as { sandboxPermissions?: unknown; dangerouslyDisableSandbox?: unknown } | undefined;
	return (
		input?.sandboxPermissions === "workspace-write" ||
		input?.sandboxPermissions === "full-access" ||
		input?.dangerouslyDisableSandbox === true
	);
}

export const isUnsandboxedBash = isEscalatedBash;
