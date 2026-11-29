import { basename, resolve } from "node:path";
import type { PermissionMode } from "@argon/shared";
import { patchedPaths } from "../apply-patch.ts";
import { resolveToolPath, within } from "../sandbox-policy.ts";

export const READ_ONLY_GIT_COMMANDS = [
	"status",
	"diff",
	"log",
	"show",
	"blame",
	"rev-parse",
	"ls-files",
	"shortlog",
	"grep",
] as const;

export const PROTECTED_STATE_FILENAMES = [
	"auth.json",
	"settings.json",
	"models.json",
	"project-trust.json",
	"mcp.json",
] as const;

export interface SubagentPolicy {
	argonHome: string;
	agentDir: string;
	deny: readonly string[];
	permissionMode?: PermissionMode;
}

/** Tool name, or `toolName: glob pattern` (supports `*` and `?`). */
export function isDenyPattern(value: unknown): value is string {
	return typeof value === "string" && /^[\w-]+(?:: [^\r\n]+)?$/.test(value);
}

/** Subagents can never escalate beyond the parent's permission mode. */
export function subagentPermissionMode(parent: PermissionMode, declared?: PermissionMode): PermissionMode {
	return parent === "ask" ? "ask" : (declared ?? "auto");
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

function splitShellSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let quote: string | undefined;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (ch === "\\" && quote !== "'" && i + 1 < command.length) {
			current += ch + command[++i]!;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = undefined;
			current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		const next = command[i + 1];
		if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
			if (current.trim()) segments.push(current.trim());
			current = "";
			i++;
			continue;
		}
		if (ch === ";" || ch === "|" || ch === "\n") {
			if (current.trim()) segments.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	if (current.trim()) segments.push(current.trim());
	return segments;
}

/** Reject mutating git subcommands and global flags that redirect repo/worktree. */
export function forbiddenGitCommand(command: string): string | undefined {
	for (const segment of splitShellSegments(command)) {
		const tokens =
			segment
				.match(/(?:[^\s"'\\]|\\.|"[^"]*"|'[^']*')+/g)
				?.map((token) => token.replace(/\\(.)/g, "$1").replace(/["']/g, "")) ?? [];
		while (/^[A-Za-z_][\w]*=/.test(tokens[0] ?? "")) tokens.shift();
		if (basename(tokens[0] ?? "") !== "git") continue;
		if (tokens.slice(1).some((token) => /^-[cC]|^--(?:git-dir|work-tree)(?:=|$)/.test(token))) {
			return segment;
		}
		const subcommand = tokens[1];
		if (!subcommand || !READ_ONLY_GIT_COMMANDS.some((name) => name === subcommand)) {
			return segment;
		}
	}
	return undefined;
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
 * Cross-platform hard boundary enforced inside every subagent regardless of permission mode.
 * Returns a violation reason if blocked, or undefined if allowed.
 */
export function subagentBoundaryViolation(
	policy: SubagentPolicy,
	toolName: string,
	input: unknown,
	cwd: string,
): string | undefined {
	if (toolName === "subagent" || toolName.startsWith("subagent_")) {
		return "nested subagent calls are not allowed";
	}
	const text = extractTargetText(toolName, input);
	const denied = policy.deny.find((pattern) => matchesDenyPattern(pattern, toolName, text));
	if (denied) return `deny rule: ${denied}`;

	const protectedRoots = [...new Set([resolve(policy.argonHome), resolve(policy.agentDir)])];

	if ((toolName === "bash" || toolName === "powershell") && text) {
		const git = forbiddenGitCommand(text);
		if (git) return `mutating git command: ${git}`;
		if (
			protectedRoots.some((root) => text.includes(root)) ||
			PROTECTED_STATE_FILENAMES.some((name) => text.includes(name))
		) {
			return "Argon state directory is read-only to subagents";
		}
	}

	if (toolName === "write" || toolName === "edit") {
		const path = (input as { path?: unknown } | undefined)?.path;
		if (typeof path === "string") {
			const resolved = resolveToolPath(path, cwd);
			if (protectedRoots.some((root) => within(resolved, root))) {
				return "Argon state directory is read-only to subagents";
			}
		}
	}

	if (toolName === "apply_patch") {
		const patchInput = (input as { input?: unknown } | undefined)?.input;
		if (typeof patchInput === "string") {
			const files = patchedPaths(patchInput) ?? [];
			for (const file of files) {
				for (const target of [file.path, file.movePath].filter((p): p is string => Boolean(p))) {
					const resolved = resolveToolPath(target, cwd);
					if (protectedRoots.some((root) => within(resolved, root))) {
						return "Argon state directory is read-only to subagents";
					}
				}
			}
		}
	}

	return undefined;
}
