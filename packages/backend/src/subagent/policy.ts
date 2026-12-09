import type { PermissionMode } from "@argon/shared";
import { VM_CODEMODE_TOOLS } from "../vm-codemode/index.ts";

export interface SubagentPolicy {
	deny: readonly string[];
	/** Forked sessions declare the parent tools for cache parity but must not delegate. */
	blockSubagents?: boolean;
	permissionMode?: PermissionMode;
	/** Tool allowlist from the agent definition; when set, nested/direct calls outside it (except `codemode`) are blocked. */
	allowedTools?: readonly string[];
}

/** Tool name, or `toolName: glob pattern` (supports `*` and `?`). */
export function isDenyPattern(value: unknown): value is string {
	return typeof value === "string" && /^[\w-]+(?:: [^\r\n]+)?$/.test(value);
}

const MODE_RANK: Record<PermissionMode, number> = {
	"read-only": 0,
	"workspace-write": 1,
	"full-access": 2,
};

/** Subagents can never escalate beyond the parent's permission mode. */
export function subagentPermissionMode(parent: PermissionMode, declared?: PermissionMode): PermissionMode {
	if (!declared) return parent;
	return MODE_RANK[declared] < MODE_RANK[parent] ? declared : parent;
}

function globToRegExp(glob: string): RegExp {
	const escaped = glob
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*/g, ".*")
		.replace(/\?/g, ".");
	return new RegExp(`^${escaped}$`, "s");
}

export function matchesDenyPattern(pattern: string, toolName: string, targetText: string | null): boolean {
	const colon = pattern.indexOf(": ");
	if (colon === -1) return pattern === toolName;
	const patternTool = pattern.slice(0, colon);
	if (patternTool !== toolName) return false;
	if (targetText === null) return false;
	return globToRegExp(pattern.slice(colon + 2)).test(targetText);
}

function extractTargetText(toolName: string, input: unknown): string | null {
	if (!input || typeof input !== "object") return null;
	const obj = input as Record<string, unknown>;
	if (toolName === "bash" || toolName === "powershell") {
		return typeof obj.command === "string" ? obj.command : null;
	}
	if (typeof obj.path === "string") return obj.path;
	if (toolName === "apply_patch" && typeof obj.input === "string") return obj.input;
	return null;
}

/**
 * Explicit user deny rules enforced regardless of permission mode.
 * Returns a violation reason if blocked, or undefined if allowed.
 */
/** Code-mode wrappers run nothing themselves; the tools they call are checked one by one (nested calls). */
const CODEMODE_WRAPPERS = new Set<string>(["codemode", ...VM_CODEMODE_TOOLS]);

export function subagentBoundaryViolation(
	policy: SubagentPolicy,
	toolName: string,
	input: unknown,
): string | undefined {
	if (policy.blockSubagents && ["Agent", "get_subagent_result", "steer_subagent", "stop_subagent"].includes(toolName)) {
		return `subagent nesting is not allowed: ${toolName}`;
	}
	if (
		policy.allowedTools &&
		!CODEMODE_WRAPPERS.has(toolName) &&
		!policy.allowedTools.includes(toolName) &&
		!(
			["edit", "write", "apply_patch"].includes(toolName) &&
			policy.allowedTools.some((name) => ["edit", "write", "apply_patch"].includes(name))
		)
	) {
		return `tool "${toolName}" is not in allowed tools`;
	}
	const text = extractTargetText(toolName, input);
	const denied = policy.deny.find((pattern) => matchesDenyPattern(pattern, toolName, text));
	if (denied) return `deny rule: ${denied}`;

	return undefined;
}
