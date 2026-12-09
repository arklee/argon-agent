import { dirname } from "node:path";
import type { PermissionMode, PermissionRule } from "@argon/shared";
import { patchedPaths } from "./apply-patch.ts";
import { isReadOnlyBrowserCall } from "./browser/index.ts";
import { BUILTIN_CODEMODE_AUTO_ALLOW } from "./codemode-registry.ts";
import { READ_ONLY_TOOLS, type ToolCallCheck } from "./permissions.ts";
import { canonicalPath, SandboxPolicy, within } from "./sandbox-policy.ts";
import { type ArgonSettingsStore, suggestRule } from "./settings.ts";
import { type SubagentPolicy, subagentBoundaryViolation } from "./subagent/policy.ts";

export type EscalationMode = "workspace-write" | "full-access";

export type SessionGrant =
	| { kind: "writable_dir"; dir: string }
	| { kind: "escalation"; mode: EscalationMode }
	| { kind: "tool"; toolName: string };

export type ToolPolicyDecision =
	| { kind: "allow" }
	| { kind: "deny"; reason: string }
	| {
			kind: "ask";
			unsandboxed?: boolean;
			requestedMode?: EscalationMode;
			justification?: string;
			sessionGrant?: SessionGrant;
			sessionGrantLabel?: string;
			suggestedRule?: PermissionRule;
	  };

const BUILTIN_AUTO_ALLOW: Record<string, string> = {
	...BUILTIN_CODEMODE_AUTO_ALLOW,
	ask: "builtin:ask",
	subagent: "builtin:subagent",
	Agent: "builtin:subagent",
	get_subagent_result: "builtin:subagent",
	steer_subagent: "builtin:subagent",
	stop_subagent: "builtin:subagent",
	update_plan: "builtin:todo",
	propose_plan: "builtin:plan-mode",
};

const FILE_WRITE_TOOLS = new Set(["write", "edit", "codex_imagegen"]);

export function parseBashEscalation(input: unknown): {
	requestedMode?: EscalationMode;
	justification?: string;
} {
	if (!input || typeof input !== "object") return {};
	const obj = input as {
		sandboxPermissions?: unknown;
		dangerouslyDisableSandbox?: unknown;
		justification?: unknown;
	};
	let requestedMode: EscalationMode | undefined;
	if (obj.sandboxPermissions === "workspace-write" || obj.sandboxPermissions === "full-access") {
		requestedMode = obj.sandboxPermissions;
	} else if (obj.dangerouslyDisableSandbox === true) {
		requestedMode = "full-access";
	}
	const justification =
		typeof obj.justification === "string" && obj.justification.trim() ? obj.justification.trim() : undefined;
	return { requestedMode, justification };
}

export function mergeEscalationMode(current: EscalationMode | undefined, granted: EscalationMode): EscalationMode {
	if (current === "full-access" || granted === "full-access") return "full-access";
	return "workspace-write";
}

function escalationCovers(granted: EscalationMode | undefined, requested: EscalationMode): boolean {
	if (!granted) return false;
	if (granted === "full-access") return true;
	return requested === "workspace-write";
}

function targetDirForPath(policy: SandboxPolicy, path: string): string | undefined {
	try {
		return dirname(canonicalPath(policy.resolve(path)));
	} catch {
		return undefined;
	}
}

export interface EvaluateToolCallParams {
	check: ToolCallCheck;
	permissionMode: PermissionMode;
	cwd: string;
	argonHome: string;
	sandboxSupported: boolean;
	subagentPolicy?: SubagentPolicy;
	extraWritableRoots?: readonly string[];
	sessionWritableRoots: ReadonlySet<string>;
	sessionEscalationMode?: EscalationMode;
	sessionAllowedTools: ReadonlySet<string>;
	settings?: ArgonSettingsStore;
	isVerifiedBuiltin?: (toolName: string, expectedPath: string) => boolean;
}

export function evaluateToolCall(params: EvaluateToolCallParams): ToolPolicyDecision {
	const {
		check,
		permissionMode,
		cwd,
		argonHome,
		sandboxSupported,
		subagentPolicy,
		extraWritableRoots = [],
		sessionWritableRoots,
		sessionEscalationMode,
		sessionAllowedTools,
		settings,
		isVerifiedBuiltin,
	} = params;

	// 1. Subagent explicit boundaries apply regardless of permissionMode.
	if (subagentPolicy) {
		const violation = subagentBoundaryViolation(subagentPolicy, check.toolName, check.input);
		if (violation) {
			return {
				kind: "deny",
				reason: `Subagent boundary violation (${violation}). Do not rephrase and retry; report the blocker.`,
			};
		}
	}

	// 2. Full-access mode allows everything.
	if (permissionMode === "full-access") {
		return { kind: "allow" };
	}

	// 3. Verified built-in meta-tools never need approval.
	const expectedBuiltinPath = BUILTIN_AUTO_ALLOW[check.toolName];
	if (expectedBuiltinPath && isVerifiedBuiltin?.(check.toolName, expectedBuiltinPath)) {
		return { kind: "allow" };
	}

	const combinedExtraRoots = [...new Set([...extraWritableRoots, ...sessionWritableRoots])];
	const policy = new SandboxPolicy(cwd, argonHome, undefined, undefined, combinedExtraRoots);

	// 4. Built-in read-only tools: allow unless targeting readDeny.
	const rawPath = (check.input as { path?: unknown } | undefined)?.path;
	const safePath = typeof rawPath === "string" ? rawPath : ".";
	if (READ_ONLY_TOOLS.has(check.toolName)) {
		const recursive = check.toolName === "grep" || check.toolName === "find";
		if (policy.canRead(safePath, recursive)) return { kind: "allow" };
		if (sessionAllowedTools.has(check.toolName) || settings?.allows(check.toolName, check.input, cwd)) {
			return { kind: "allow" };
		}
		return {
			kind: "ask",
			sessionGrant: { kind: "tool", toolName: check.toolName },
			suggestedRule: suggestRule(check.toolName, check.input),
		};
	}

	// 5. Read-only browser calls.
	if (isReadOnlyBrowserCall(check.toolName, check.input)) {
		return { kind: "allow" };
	}

	// 6. File-writing built-in tools (write / edit / codex_imagegen / apply_patch).
	if (check.toolName === "apply_patch" || FILE_WRITE_TOOLS.has(check.toolName)) {
		const targetPaths: string[] = [];
		if (check.toolName === "apply_patch") {
			const patches = patchedPaths((check.input as { input?: string } | undefined)?.input ?? "") ?? [];
			for (const file of patches) {
				targetPaths.push(file.path);
				if (file.movePath) targetPaths.push(file.movePath);
			}
		} else if (typeof rawPath === "string") {
			targetPaths.push(rawPath);
		}

		if (targetPaths.length > 0) {
			const allowedInSessionRoots = targetPaths.every((p) => {
				try {
					const real = canonicalPath(policy.resolve(p));
					return [...sessionWritableRoots].some((root) => within(real, canonicalPath(root)));
				} catch {
					return false;
				}
			});

			if (permissionMode === "workspace-write") {
				if (targetPaths.every((p) => policy.canWrite(p))) return { kind: "allow" };
			} else if (allowedInSessionRoots) {
				return { kind: "allow" };
			}

			if (settings?.allows(check.toolName, check.input, cwd)) {
				return { kind: "allow" };
			}

			const firstBlocked =
				permissionMode === "workspace-write"
					? (targetPaths.find((p) => !policy.canWrite(p)) ?? targetPaths[0])
					: targetPaths[0];
			const dir = firstBlocked ? targetDirForPath(policy, firstBlocked) : undefined;
			return {
				kind: "ask",
				...(permissionMode === "read-only" ? { requestedMode: "workspace-write" as const } : {}),
				...(dir
					? {
							sessionGrant: { kind: "writable_dir", dir },
							sessionGrantLabel: `Allow writes in ${dir} for this session`,
						}
					: { sessionGrant: { kind: "tool", toolName: check.toolName } }),
				suggestedRule: suggestRule(check.toolName, check.input),
			};
		}

		// Malformed file-write call with no target path falls through to approval.
		if (sessionAllowedTools.has(check.toolName) || settings?.allows(check.toolName, check.input, cwd)) {
			return { kind: "allow" };
		}
		return {
			kind: "ask",
			sessionGrant: { kind: "tool", toolName: check.toolName },
			suggestedRule: suggestRule(check.toolName, check.input),
		};
	}

	// 7. Shell execution (bash).
	if (check.toolName === "bash") {
		const { requestedMode, justification } = parseBashEscalation(check.input);

		if (!sandboxSupported) {
			if (
				escalationCovers(sessionEscalationMode, "full-access") ||
				settings?.allows(check.toolName, check.input, cwd)
			) {
				return { kind: "allow" };
			}
			return {
				kind: "ask",
				unsandboxed: true,
				requestedMode: "full-access",
				justification,
				sessionGrant: { kind: "escalation", mode: "full-access" },
				sessionGrantLabel: "Allow unsandboxed bash for this session",
				suggestedRule: suggestRule(check.toolName, check.input),
			};
		}

		if (!requestedMode || (requestedMode === "workspace-write" && permissionMode === "workspace-write")) {
			return { kind: "allow" };
		}

		if (escalationCovers(sessionEscalationMode, requestedMode)) {
			return { kind: "allow" };
		}

		return {
			kind: "ask",
			unsandboxed: requestedMode === "full-access",
			requestedMode,
			justification,
			sessionGrant: { kind: "escalation", mode: requestedMode },
			sessionGrantLabel:
				requestedMode === "workspace-write"
					? "Allow workspace-write bash for this session"
					: "Allow escalated bash for this session",
			// Saved rules never cover full-access escalation.
			suggestedRule: requestedMode === "workspace-write" ? suggestRule(check.toolName, check.input) : undefined,
		};
	}

	// 8. All other tools (MCP, third-party extensions).
	if (sessionAllowedTools.has(check.toolName) || settings?.allows(check.toolName, check.input, cwd)) {
		return { kind: "allow" };
	}
	return {
		kind: "ask",
		sessionGrant: { kind: "tool", toolName: check.toolName },
		suggestedRule: suggestRule(check.toolName, check.input),
	};
}
