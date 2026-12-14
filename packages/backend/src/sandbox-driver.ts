import { spawn, spawnSync } from "node:child_process";
import { win32 } from "node:path";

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

export const ORPHANS_STOPPED =
	"\n[Background processes this command left running (for example with & or nohup) were stopped when it exited. Run long-lived commands directly with exec_command: they keep running and their exit is reported.]\n";

export interface SpawnSandboxedOptions {
	/** Managed commands own the whole process group, including children left after the shell exits. */
	cleanupGroup?: boolean;
	ptyInput?: (write: (data: string) => void) => void;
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
			// Native full-access and approved escalations run outside the ACL Job.
			const root = process.env.SystemRoot;
			if (!root || !win32.isAbsolute(root)) throw new Error("Missing Windows system root");
			const result = spawnSync(win32.join(root, "System32", "taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
				windowsHide: true,
				stdio: "ignore",
				timeout: 5000,
			});
			if (result.status !== 0) process.kill(pid, "SIGKILL");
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

export async function loadExecPty() {
	try {
		const { spawn } = await import("@lydell/node-pty");
		if (typeof spawn === "function") return spawn;
	} catch {
		// The optional platform binary may be missing.
	}
	throw new Error("PTY unavailable: could not load @lydell/node-pty. Retry with tty: false.");
}

export async function spawnSandboxedArgv(
	argv: readonly string[],
	cwd: string,
	options: SpawnSandboxedOptions,
): Promise<SpawnSandboxedResult> {
	const [command, ...args] = argv;
	if (!command) return Promise.reject(new Error("Empty sandboxed command argv"));

	const spawnPty = options.ptyInput ? await loadExecPty() : undefined;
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

		const pty = spawnPty?.(command, args, { cwd, env, name: "dumb", cols: 120, rows: 30 });
		const child = pty
			? undefined
			: spawn(command, args, {
					cwd,
					env,
					detached: process.platform !== "win32",
					stdio: ["ignore", "pipe", "pipe"],
				});

		const onChunk = (chunk: Buffer) => {
			outputTail = appendTail(outputTail, chunk.toString("utf8"));
			options.onData(chunk);
		};
		child?.stdout.on("data", onChunk);
		child?.stderr.on("data", onChunk);

		let timer: NodeJS.Timeout | undefined;
		const pid = pty?.pid ?? child?.pid;
		let groupKilled = false;
		let exited = false;
		const stop = () => {
			if (process.platform === "win32" && exited) return;
			if (!options.cleanupGroup || process.platform === "win32") return killProcessTree(pid);
			if (!pid || groupKilled) return;
			try {
				process.kill(-pid, "SIGKILL");
				groupKilled = true;
				// After the shell exits the group only holds what it left behind (`cmd &`, `nohup`). Say so, or the
				// model sees a clean exit and keeps waiting for a process that no longer exists.
				if (exited && !options.signal?.aborted && !timedOut) options.onData(Buffer.from(ORPHANS_STOPPED));
			} catch {
				// Only fall back while the leader is still ours.
				if (!exited) {
					try {
						process.kill(pid, "SIGKILL");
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

		if (options.cleanupGroup && child) {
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

		child?.on("error", (error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		});

		let ptyError: Error | undefined;
		const close = (code: number | null) => {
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
			if (ptyError) reject(ptyError);
			else resolve({ exitCode: code, outputTail });
		};
		child?.on("close", close);
		if (pty) {
			pty.onData((data) => onChunk(Buffer.from(data)));
			pty.onExit(({ exitCode, signal }) => {
				exited = true;
				if (options.cleanupGroup) stop();
				close(signal ? null : exitCode);
			});
			// node-pty also forwards normal POSIX EOF and transient read errors.
			(pty as typeof pty & { on?: (event: "error", listener: (error: NodeJS.ErrnoException) => void) => void }).on?.(
				"error",
				(error) => {
					if (error.code === "EIO" || error.code === "EAGAIN") return;
					ptyError = error;
					stop();
				},
			);
			options.ptyInput?.((data) => pty.write(data));
		}
	});
}
