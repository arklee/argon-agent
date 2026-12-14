import { dirname } from "node:path";
import type { PermissionMode, PermissionRule } from "@argon/shared";
import { patchedPaths } from "./apply-patch.ts";
import { isReadOnlyBrowserCall } from "./browser/index.ts";
import { BUILTIN_CODEMODE_AUTO_ALLOW } from "./codemode-registry.ts";
import { CODEX_TOOLS_SUPPORTED, supportsCodexTools } from "./codex-support.ts";
import { isEscalatedBash, READ_ONLY_TOOLS, shellCommand, type ToolCallCheck } from "./permissions.ts";
import { canonicalPath, resolveExecWorkdir, SandboxPolicy, within } from "./sandbox-policy.ts";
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
	get_goal: "builtin:goal",
	update_goal: "builtin:goal",
	exit_plan_mode: "builtin:argon-plan-mode",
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
	lookupExecLaunch?: (id: number) => import("./exec-session-manager.ts").ExecLaunch | undefined;
	check: ToolCallCheck;
	permissionMode: PermissionMode;
	cwd: string;
	argonHome: string;
	sandboxSupported: boolean;
	subagentPolicy?: SubagentPolicy;
	planMode?: { planPath: string };
	extraWritableRoots?: readonly string[];
	sessionWritableRoots: ReadonlySet<string>;
	sessionEscalationMode?: EscalationMode;
	sessionAllowedTools: ReadonlySet<string>;
	settings?: ArgonSettingsStore;
	isVerifiedBuiltin?: (toolName: string, expectedPath: string) => boolean;
}

// Run before both Plan Mode and full-access: neither may bypass platform checks or one-shot approvals.
function evaluateCodexTool(params: EvaluateToolCallParams): ToolPolicyDecision | undefined {
	const { check, cwd, argonHome, sandboxSupported, planMode, isVerifiedBuiltin } = params;
	const { toolName, input } = check;
	if (toolName !== "exec_command" && toolName !== "write_stdin" && toolName !== "view_image") return undefined;
	if (!isVerifiedBuiltin?.(toolName, "builtin:codex-tools")) return { kind: "ask" };
	const args = input as Record<string, unknown> | undefined;
	if (toolName === "view_image") {
		if (typeof args?.path !== "string" || !args.path) return { kind: "deny", reason: "Missing image path." };
		return new SandboxPolicy(cwd, argonHome).canRead(args.path) ? { kind: "allow" } : { kind: "ask" };
	}

	const codexSupported = params.settings?.support ? supportsCodexTools(params.settings.support) : CODEX_TOOLS_SUPPORTED;
	if (!sandboxSupported || !codexSupported)
		return {
			kind: "deny",
			reason: "Unified Exec requires an OS sandbox (macOS Seatbelt, Linux bubblewrap or the Windows ACL sandbox).",
		};
	if (toolName === "write_stdin") {
		if (
			typeof args?.session_id !== "number" ||
			!Number.isSafeInteger(args.session_id) ||
			(args.chars !== undefined && typeof args.chars !== "string") ||
			(args.terminate && args.chars)
		)
			return { kind: "deny", reason: "Invalid write_stdin arguments." };
		if (!args.chars) return { kind: "allow" };
		if (planMode) return { kind: "deny", reason: "Plan Mode does not allow stdin" };
		const launch = params.lookupExecLaunch?.(args.session_id);
		if (!launch) return { kind: "deny", reason: "Unknown or expired exec session" };
		if (!launch.tty) return { kind: "deny", reason: "Pipe commands do not support stdin" };
		// Input reaches a process already confined by its launch sandbox, which runs sandboxed commands without
		// asking in every mode. Ask only when that sandbox was widened or the mode changed since launch.
		// Never match input against shell rules.
		if (launch.escalated || launch.mode !== params.permissionMode) return { kind: "ask" };
		return { kind: "allow" };
	}

	if (!shellCommand(toolName, input)?.trim() || args?.shell !== undefined || args?.login !== undefined)
		return { kind: "deny", reason: "Expected a command using the fixed session shell." };
	if (args?.workdir !== undefined) {
		// Preflight only. The launcher must revalidate and keep the sandbox rooted at cwd.
		try {
			resolveExecWorkdir(args.workdir, cwd, argonHome);
		} catch {
			return { kind: "deny", reason: "workdir must be an accessible directory inside the workspace." };
		}
	}
	if (args?.sandbox_permissions === undefined || args.sandbox_permissions === "use_default") return { kind: "allow" }; // The sandbox enforces the effective mode (read-only during Plan Mode).
	if (!isEscalatedBash(check)) return { kind: "deny", reason: "Unsupported sandbox_permissions." };
	if (planMode) return { kind: "deny", reason: "Plan Mode: exec_command escalation is not allowed." };
	// The Windows ACL sandbox cannot keep readDeny once widened, and native execution must not stand in for it.
	if (params.settings?.support?.mechanism === "windows-acl")
		return {
			kind: "deny",
			reason: "Escalation is unavailable in the Windows sandbox. Ask the user to switch to full access instead.",
		};
	return {
		kind: "ask",
		requestedMode: "full-access",
		justification: typeof args.justification === "string" ? args.justification.trim() || undefined : undefined,
	};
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
		planMode,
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

	const codexDecision = evaluateCodexTool(params);
	if (codexDecision) return codexDecision;

	if (planMode) {
		const name = check.toolName;
		const policy = new SandboxPolicy(cwd, argonHome);
		const rawPath = (check.input as { path?: unknown } | undefined)?.path;
		const matchesPlan = (path: string) => {
			try {
				return canonicalPath(policy.resolve(path)) === canonicalPath(policy.resolve(planMode.planPath));
			} catch {
				return false;
			}
		};
		if (FILE_WRITE_TOOLS.has(name) || name === "apply_patch") {
			const patches =
				name === "apply_patch" ? patchedPaths((check.input as { input?: string })?.input ?? "") : undefined;
			const allowed =
				name === "apply_patch"
					? !!patches?.length &&
						patches.every((p) => (p.op === "add" || p.op === "update") && !p.movePath && matchesPlan(p.path))
					: typeof rawPath === "string" && matchesPlan(rawPath);
			return allowed
				? { kind: "allow" }
				: {
						kind: "deny",
						reason: `Plan Mode: the working tree is read-only. Only the plan file ${planMode.planPath} can be written.`,
					};
		}
		if (name === "bash" || name === "powershell") {
			if (parseBashEscalation(check.input).requestedMode)
				return { kind: "deny", reason: `Plan Mode: ${name} escalation is not allowed.` };
			return sandboxSupported ? { kind: "allow" } : { kind: "ask", unsandboxed: true };
		}
		if (name === "exit_plan_mode" && subagentPolicy)
			return { kind: "deny", reason: "Subagents cannot exit Plan Mode." };
		if (name === "update_plan") return { kind: "deny", reason: "Plan Mode: write the plan into the plan file." };
		if (READ_ONLY_TOOLS.has(name))
			return policy.canRead(typeof rawPath === "string" ? rawPath : ".", name === "grep" || name === "find")
				? { kind: "allow" }
				: { kind: "ask" };
		const builtinPath = BUILTIN_AUTO_ALLOW[name];
		if (isReadOnlyBrowserCall(name, check.input) || (builtinPath && isVerifiedBuiltin?.(name, builtinPath)))
			return { kind: "allow" };
		return { kind: "ask" };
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

	// 7. Shell execution.
	if (check.toolName === "bash" || check.toolName === "powershell") {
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
				sessionGrantLabel: `Allow unsandboxed ${check.toolName} for this session`,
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
					? `Allow workspace-write ${check.toolName} for this session`
					: `Allow escalated ${check.toolName} for this session`,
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
