import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerFailureRule, SandboxMode, SpawnSandboxedOptions, SpawnSandboxedResult } from "./sandbox-driver.ts";
import { appendTail } from "./sandbox-driver.ts";
import { canonicalPath } from "./sandbox-policy.ts";

export const WINDOWS_DENIAL_SIGNATURES: readonly string[] = [
	"access is denied",
	"unauthorizedaccessexception",
	"eperm",
	"eacces",
];

export const WINDOWS_RUNNER_FAILURE_RULES: readonly RunnerFailureRule[] = [
	{
		allowedExitCodes: [127],
		fatalSignatures: ["windows-acl-run: "],
	},
];

type WinAclModule = typeof import("../vendor/dsh-sandbox-windows-acl/src/index.ts");
type AclSandboxInstance = InstanceType<WinAclModule["AclSandbox"]>;

interface SessionSandboxEntry {
	cwd: string;
	mode: SandboxMode;
	tempDir: string;
	sandbox: AclSandboxInstance;
}

export class WindowsAclHost {
	private modulePromise: Promise<WinAclModule> | undefined;
	private readonly sessions = new Map<string, SessionSandboxEntry>();
	private readonly sessionQueues = new Map<string, Promise<void>>();

	private async loadModule(): Promise<WinAclModule> {
		if (process.platform !== "win32") {
			throw new Error("WindowsAclHost is only supported on Windows");
		}
		this.modulePromise ??= import("../vendor/dsh-sandbox-windows-acl/src/index.ts");
		return this.modulePromise;
	}

	private async ensureSessionSandbox(sessionId: string, cwd: string, mode: SandboxMode): Promise<SessionSandboxEntry> {
		const resolvedCwd = canonicalPath(cwd);
		const existing = this.sessions.get(sessionId);
		if (existing && existing.cwd === resolvedCwd && existing.mode === mode) {
			return existing;
		}
		if (existing) {
			this.cleanupEntry(existing);
			this.sessions.delete(sessionId);
		}

		const mod = await this.loadModule();
		if (mode === "full-write-keep-read-deny") {
			throw new Error("Windows ACL sandbox does not support readDeny preservation in full-write mode");
		}
		const tempDir = mkdtempSync(join(tmpdir(), "argon-sbx-"));
		const sandbox =
			mode === "read-only"
				? new mod.AclSandbox({
						writableDirs: [],
						tempDir: null,
						mode: "read-only",
					})
				: new mod.AclSandbox({
						writableDirs: [resolvedCwd],
						tempDir,
						writeSid: mod.workspaceWriteSid(resolvedCwd),
						tempWriteSid: mod.tempWriteSid(tempDir),
						mode: "workspace-write",
					});
		try {
			await sandbox.init();
		} catch (error) {
			try {
				sandbox.dispose();
			} catch {
				// Ignore cleanup errors after failed init.
			}
			rmSync(tempDir, { recursive: true, force: true });
			throw error;
		}
		const entry: SessionSandboxEntry = { cwd: resolvedCwd, mode, tempDir, sandbox };
		this.sessions.set(sessionId, entry);
		return entry;
	}

	private async runSerialized<T>(sessionId: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
		const prev = this.sessionQueues.get(sessionId) ?? Promise.resolve();
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		const tail = prev.then(() => current);
		this.sessionQueues.set(sessionId, tail);

		try {
			await prev;
			if (signal?.aborted) throw new Error("aborted");
			return await fn();
		} finally {
			release();
			if (this.sessionQueues.get(sessionId) === tail) {
				this.sessionQueues.delete(sessionId);
			}
		}
	}

	async exec(
		argv: readonly string[],
		cwd: string,
		sessionId: string,
		mode: SandboxMode,
		options: SpawnSandboxedOptions & { extraEnv?: Record<string, string> },
	): Promise<SpawnSandboxedResult> {
		return this.runSerialized(sessionId, options.signal, () =>
			this.execSerialized(argv, cwd, sessionId, mode, options),
		);
	}

	private async execSerialized(
		argv: readonly string[],
		cwd: string,
		sessionId: string,
		mode: SandboxMode,
		options: SpawnSandboxedOptions & { extraEnv?: Record<string, string> },
	): Promise<SpawnSandboxedResult> {
		const [command, ...args] = argv;
		if (!command) throw new Error("Empty command argv");
		if (options.signal?.aborted) throw new Error("aborted");

		const entry = await this.ensureSessionSandbox(sessionId, cwd, mode);

		// ACL spawn inherits process.env. The rest of options.env is still not forwarded.
		const overrides = {
			...options.extraEnv,
			...(mode === "workspace-write" ? { TMP: entry.tempDir, TEMP: entry.tempDir } : {}),
		};
		const previous = new Map<string, string | undefined>();
		let child: ReturnType<AclSandboxInstance["spawn"]>;
		try {
			for (const [key, value] of Object.entries(overrides)) {
				previous.set(key, process.env[key]);
				process.env[key] = value;
			}
			child = entry.sandbox.spawn({ command, args, cwd: entry.cwd, stdio: "pipe" });
		} finally {
			for (const [key, value] of previous) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
		let timedOut = false;
		let timer: NodeJS.Timeout | undefined;
		const killChild = () => {
			try {
				process.kill(child.pid, "SIGKILL");
			} catch {
				// Already exited.
			}
		};

		if (options.timeout !== undefined && options.timeout > 0) {
			timer = setTimeout(() => {
				timedOut = true;
				killChild();
			}, options.timeout * 1000);
		}
		const onAbort = () => killChild();
		options.signal?.addEventListener("abort", onAbort, { once: true });

		try {
			const res = await child.wait();
			let outputTail = "";
			if (res.stdout.length > 0) {
				outputTail = appendTail(outputTail, res.stdout.toString("utf8"));
				options.onData(res.stdout);
			}
			if (res.stderr.length > 0) {
				outputTail = appendTail(outputTail, res.stderr.toString("utf8"));
				options.onData(res.stderr);
			}
			if (options.signal?.aborted) throw new Error("aborted");
			if (timedOut) throw new Error(`timeout:${options.timeout}`);
			return { exitCode: res.exitCode, outputTail };
		} finally {
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
		}
	}

	forget(sessionId: string): void {
		const entry = this.sessions.get(sessionId);
		if (!entry) return;
		this.sessions.delete(sessionId);
		this.cleanupEntry(entry);
	}

	dispose(): void {
		for (const entry of this.sessions.values()) {
			this.cleanupEntry(entry);
		}
		this.sessions.clear();
	}

	private cleanupEntry(entry: SessionSandboxEntry): void {
		try {
			entry.sandbox.dispose();
		} catch {
			// Best-effort cleanup.
		}
		try {
			rmSync(entry.tempDir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup.
		}
	}
}
