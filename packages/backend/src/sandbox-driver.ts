import { spawn } from "node:child_process";

export type SandboxMode = "read-only" | "workspace-write" | "full-write-keep-read-deny";

export interface RunnerFailureRule {
	allowedExitCodes?: readonly number[];
	fatalSignatures: readonly string[];
	informationalLines?: readonly string[];
}

export interface WrappedCommand {
	argv: string[];
	denialSignatures: readonly string[];
	runnerFailureRules: readonly RunnerFailureRule[];
}

export interface SandboxOutcome {
	runnerFailure?: string;
	denied: boolean;
}

const OUTPUT_TAIL_LIMIT = 16_384;

export function appendTail(current: string, chunk: string): string {
	const next = current + chunk;
	return next.length > OUTPUT_TAIL_LIMIT ? next.slice(-OUTPUT_TAIL_LIMIT) : next;
}

export function classifySandboxOutcome(
	exitCode: number | null,
	output: string,
	denialSignatures: readonly string[],
	runnerFailureRules: readonly RunnerFailureRule[],
): SandboxOutcome {
	if (exitCode === 0) return { denied: false };

	const lines = output.split(/\r?\n/).map((line) => line.trim());
	for (const rule of runnerFailureRules) {
		if (rule.allowedExitCodes && (exitCode === null || !rule.allowedExitCodes.includes(exitCode))) {
			continue;
		}
		const infoSet = new Set((rule.informationalLines ?? []).map((line) => line.trim().toLowerCase()));
		for (const line of lines) {
			if (!line) continue;
			const lower = line.toLowerCase();
			if (infoSet.has(lower)) continue;
			if (rule.fatalSignatures.some((sig) => lower.includes(sig.toLowerCase()))) {
				return { runnerFailure: line, denied: false };
			}
		}
	}

	const lowerOutput = output.toLowerCase();
	const denied = denialSignatures.some((sig) => lowerOutput.includes(sig.toLowerCase()));
	return { denied };
}

export interface SpawnSandboxedOptions {
	/** Managed commands own the whole process group, including children left after the shell exits. */
	cleanupGroup?: boolean;
	onData: (data: Buffer) => void;
	signal?: AbortSignal;
	timeout?: number;
	env?: NodeJS.ProcessEnv;
}

export interface SpawnSandboxedResult {
	exitCode: number | null;
	outputTail: string;
}

function killProcessTree(pid: number | undefined): void {
	if (!pid) return;
	try {
		if (process.platform === "win32") {
			process.kill(pid, "SIGKILL");
		} else {
			process.kill(-pid, "SIGKILL");
		}
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Process already exited.
		}
	}
}

export function spawnSandboxedArgv(
	argv: readonly string[],
	cwd: string,
	options: SpawnSandboxedOptions,
): Promise<SpawnSandboxedResult> {
	const [command, ...args] = argv;
	if (!command) return Promise.reject(new Error("Empty sandboxed command argv"));

	return new Promise((resolve, reject) => {
		if (options.signal?.aborted) {
			reject(new Error("aborted"));
			return;
		}

		// The outer shell/command must not source attacker-controlled startup files.
		const env = { ...(options.env ?? process.env) };
		delete env.BASH_ENV;
		delete env.ENV;

		let outputTail = "";
		let timedOut = false;
		let settled = false;

		const child = spawn(command, args, {
			cwd,
			env,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
		});

		const onChunk = (chunk: Buffer) => {
			outputTail = appendTail(outputTail, chunk.toString("utf8"));
			options.onData(chunk);
		};
		child.stdout?.on("data", onChunk);
		child.stderr?.on("data", onChunk);

		let timer: NodeJS.Timeout | undefined;
		let groupKilled = false;
		let exited = false;
		const stop = () => {
			if (!options.cleanupGroup || process.platform === "win32") return killProcessTree(child.pid);
			if (!child.pid || groupKilled) return;
			try {
				process.kill(-child.pid, "SIGKILL");
				groupKilled = true;
			} catch {
				// Only fall back while the leader is still ours.
				if (!exited) {
					try {
						process.kill(child.pid, "SIGKILL");
					} catch {
						// Still wait for exit; failing to signal is not completion.
					}
				}
			}
		};
		if (options.timeout !== undefined && options.timeout > 0) {
			timer = setTimeout(() => {
				timedOut = true;
				stop();
			}, options.timeout * 1000);
		}

		options.signal?.addEventListener("abort", stop, { once: true });

		const cleanup = () => {
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener("abort", stop);
		};

		if (options.cleanupGroup) {
			child.once("exit", () => {
				// Never target this PID again from a delayed timeout/abort. A descendant
				// outside the group can keep inherited pipes open indefinitely.
				exited = true;
				cleanup();
				if (process.platform !== "win32") stop();
				timer = setTimeout(() => {
					child.stdout.destroy();
					child.stderr.destroy();
				}, 500);
			});
		}

		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		});

		child.on("close", (code) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (options.signal?.aborted) {
				reject(new Error("aborted"));
				return;
			}
			if (timedOut) {
				reject(new Error(`timeout:${options.timeout}`));
				return;
			}
			resolve({ exitCode: code, outputTail });
		});
	});
}
