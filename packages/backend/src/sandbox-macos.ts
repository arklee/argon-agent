import { existsSync } from "node:fs";
import type { RunnerFailureRule, SandboxMode, WrappedCommand } from "./sandbox-driver.ts";
import { canonicalPath, PROTECTED_NAMES, type SandboxPolicy } from "./sandbox-policy.ts";

export const SANDBOX_EXEC_PATH = "/usr/bin/sandbox-exec";

export const SEATBELT_DENIAL_SIGNATURES: readonly string[] = [
	"operation not permitted",
	"permission denied",
	"sandbox-exec:",
];

export const SEATBELT_RUNNER_FAILURE_RULES: readonly RunnerFailureRule[] = [
	{
		allowedExitCodes: [64, 65, 71],
		fatalSignatures: ["sandbox-exec:"],
	},
];

export interface SeatbeltOptions {
	mode?: SandboxMode;
	proxyPort?: number;
	offline?: boolean;
}

export function probeSeatbelt(): { ok: true } | { ok: false; reason: string } {
	if (existsSync(SANDBOX_EXEC_PATH)) return { ok: true };
	return { ok: false, reason: `${SANDBOX_EXEC_PATH} not found` };
}

function sbplString(value: string): string {
	return JSON.stringify(value);
}

function protectedNameRegex(name: string): string {
	const escaped = name
		.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
		.replace(/[a-z]/gi, (letter) => `[${letter.toLowerCase()}${letter.toUpperCase()}]`);
	return `/${escaped}(/|$)`;
}

// Last match wins, so these follow the read denies. Writes stay denied by writeDeny.
function readAllowRules(policy: SandboxPolicy) {
	return policy.readAllow.map((allow) => `(allow file-read* (subpath ${sbplString(canonicalPath(allow))}))`);
}

export function buildSeatbeltProfile(policy: SandboxPolicy, options: SeatbeltOptions = {}): string {
	const mode = options.mode ?? "workspace-write";
	if (mode === "full-write-keep-read-deny") {
		const lines: string[] = ["(version 1)", "(allow default)"];
		for (const deny of policy.readDeny) {
			lines.push(`(deny file-read* file-write* (subpath ${sbplString(canonicalPath(deny))}))`);
		}
		lines.push(...readAllowRules(policy));
		for (const root of policy.extraWritableRoots) {
			lines.push(`(allow file-read* file-write* (subpath ${sbplString(canonicalPath(root))}))`);
		}
		return lines.join("\n");
	}

	const lines: string[] = [
		"(version 1)",
		"(allow default)",
		"(deny file-write*)",
		`(allow file-write* (literal ${sbplString("/dev/null")}))`,
	];

	if (mode === "workspace-write") {
		for (const root of policy.writableRoots) {
			lines.push(`(allow file-write* (subpath ${sbplString(canonicalPath(root))}))`);
		}
	}

	for (const deny of policy.writeDeny) {
		lines.push(`(deny file-write* (subpath ${sbplString(canonicalPath(deny))}))`);
	}

	for (const name of PROTECTED_NAMES) {
		lines.push(`(deny file-write* (regex ${sbplString(protectedNameRegex(name))}))`);
	}

	for (const deny of policy.readDeny) {
		lines.push(`(deny file-read* (subpath ${sbplString(canonicalPath(deny))}))`);
	}
	lines.push(...readAllowRules(policy));

	// Seatbelt last-match wins: grant child-owned roots (e.g. subagent memory) after deny rules.
	if (mode === "workspace-write") {
		for (const root of policy.extraWritableRoots) {
			const resolved = canonicalPath(root);
			lines.push(`(allow file-read* file-write* (subpath ${sbplString(resolved)}))`);
		}
	}

	if (options.offline) {
		lines.push("(deny network-outbound)");
	} else if (options.proxyPort !== undefined && options.proxyPort > 0) {
		lines.push("(deny network-outbound)");
		lines.push(`(allow network-outbound (remote ip ${sbplString(`localhost:${options.proxyPort}`)}))`);
	}

	return lines.join("\n");
}

export function wrapSeatbelt(
	commandArgv: readonly string[],
	policy: SandboxPolicy,
	options: SeatbeltOptions = {},
): WrappedCommand {
	const profile = buildSeatbeltProfile(policy, options);
	return {
		argv: [SANDBOX_EXEC_PATH, "-p", profile, "--", ...commandArgv],
		denialSignatures: SEATBELT_DENIAL_SIGNATURES,
		runnerFailureRules: SEATBELT_RUNNER_FAILURE_RULES,
	};
}
