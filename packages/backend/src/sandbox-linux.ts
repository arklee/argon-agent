import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import type { RunnerFailureRule, SandboxMode, WrappedCommand } from "./sandbox-driver.ts";
import { canonicalPath, type SandboxPolicy, within } from "./sandbox-policy.ts";
import { relaySource } from "./sandbox-relay.ts";

export const BWRAP_DENIAL_SIGNATURES: readonly string[] = [
	"read-only file system",
	"permission denied",
	"operation not permitted",
];

export const BWRAP_RUNNER_FAILURE_RULES: readonly RunnerFailureRule[] = [
	{
		fatalSignatures: ["bwrap: ", "Argon sandbox relay failed: "],
	},
];

export interface BwrapOptions {
	mode?: SandboxMode;
	offline?: boolean;
	proxy?: { dir: string; port: number; stripElectron: boolean };
}

export function probeBwrap(): { ok: true } | { ok: false; reason: string } {
	try {
		const res = spawnSync(
			"bwrap",
			["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-pid", "--proc", "/proc", "--unshare-net", "--", "/bin/true"],
			{ timeout: 5000, stdio: ["ignore", "ignore", "pipe"], encoding: "utf8" },
		);
		if (res.error) {
			return {
				ok: false,
				reason: `Bubblewrap (bwrap) is not available: ${res.error.message}`,
			};
		}
		if (res.status !== 0) {
			const detail = res.stderr?.trim();
			return {
				ok: false,
				reason: detail
					? `Bubblewrap (bwrap) cannot create sandbox namespaces: ${detail}`
					: `Bubblewrap (bwrap) probe exited with code ${res.status}`,
			};
		}
		return { ok: true };
	} catch (error) {
		return {
			ok: false,
			reason: `Bubblewrap (bwrap) probe failed: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

function existingPathKind(path: string): "dir" | "file" | undefined {
	try {
		if (!existsSync(path)) return undefined;
		return statSync(path).isDirectory() ? "dir" : "file";
	} catch {
		return undefined;
	}
}

export function buildBwrapArgs(policy: SandboxPolicy, options: BwrapOptions = {}): string[] {
	const mode = options.mode ?? "workspace-write";
	const rootBindFlag = mode === "full-write-keep-read-deny" ? "--bind" : "--ro-bind";
	const args: string[] = [
		rootBindFlag,
		"/",
		"/",
		"--dev",
		"/dev",
		"--unshare-pid",
		"--proc",
		"/proc",
		"--die-with-parent",
	];

	if (mode === "workspace-write") {
		args.push("--tmpfs", "/tmp");
		const boundRoots: string[] = [];
		for (const root of policy.writableRoots) {
			const resolved = canonicalPath(root);
			if (resolved === "/tmp" || resolved === "/private/tmp") continue;
			if (existingPathKind(resolved) === "dir") {
				args.push("--bind", resolved, resolved);
				boundRoots.push(resolved);
			}
		}

		for (const deny of policy.writeDeny) {
			const resolved = canonicalPath(deny);
			if (!boundRoots.some((root) => within(resolved, root))) continue;
			const kind = existingPathKind(resolved);
			if (kind) {
				args.push("--ro-bind", resolved, resolved);
			}
		}
	}

	for (const deny of policy.readDeny) {
		const resolved = canonicalPath(deny);
		const kind = existingPathKind(resolved);
		if (kind === "dir") {
			args.push("--tmpfs", resolved);
			// Mount allowed subdirectories read-only before the mask turns read-only (bwrap creates mount points).
			for (const allow of policy.readAllow) {
				const target = canonicalPath(allow);
				if (target !== resolved && within(target, resolved) && existingPathKind(target) === "dir")
					args.push("--ro-bind", target, target);
			}
			// A writable mask would let a sandboxed command appear to modify protected files.
			args.push("--remount-ro", resolved);
		} else if (kind === "file") {
			args.push("--ro-bind", "/dev/null", resolved);
		}
	}

	if (mode === "workspace-write") {
		for (const root of policy.extraWritableRoots) {
			const resolved = canonicalPath(root);
			if (existingPathKind(resolved) === "dir") {
				args.push("--bind", resolved, resolved);
			}
		}
	}

	if (mode !== "full-write-keep-read-deny") {
		if (options.proxy && !options.offline) {
			const { dir } = options.proxy;
			args.push("--bind", dir, dir);
		}
		args.push("--unshare-net");
	}

	return args;
}

export function wrapBwrap(
	commandArgv: readonly string[],
	policy: SandboxPolicy,
	options: BwrapOptions = {},
): WrappedCommand {
	const proxy = options.mode === "full-write-keep-read-deny" || options.offline ? undefined : options.proxy;
	const relay = proxy
		? [
				process.execPath,
				"--input-type=commonjs",
				"-e",
				relaySource,
				"--",
				`${proxy.dir}/proxy.sock`,
				String(proxy.port),
				proxy.stripElectron ? "1" : "0",
			]
		: [];
	return {
		argv: ["bwrap", ...buildBwrapArgs(policy, options), "--", ...relay, ...commandArgv],
		denialSignatures: BWRAP_DENIAL_SIGNATURES,
		runnerFailureRules: BWRAP_RUNNER_FAILURE_RULES,
	};
}
