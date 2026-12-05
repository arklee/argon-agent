import { randomUUID } from "node:crypto";
import { accessSync, constants, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import type { GlobalEvent, MethodResult, TerminalEvent, TerminalInfo } from "@argon/shared";
import type { IPty, spawn } from "@lydell/node-pty";
import { log } from "./log.ts";
import { RequestError } from "./request-error.ts";

export type TerminalSpawn = (
	shell: string,
	args: string[],
	options: Parameters<typeof spawn>[2],
) => Pick<IPty, "process" | "onData" | "onExit" | "write" | "resize" | "kill"> & {
	on?: (event: "error", listener: (error: unknown) => void) => unknown;
};
let loader: Promise<TerminalSpawn | undefined> | undefined;
export function loadTerminalSpawn(): Promise<TerminalSpawn | undefined> {
	loader ??= (async () => {
		try {
			const module = await import("@lydell/node-pty");
			return module.spawn;
		} catch {
			log.warn("Terminal support unavailable: could not load @lydell/node-pty native module");
			return undefined;
		}
	})();
	return loader;
}
export interface AgentExecResult {
	terminalId: string;
	status: "completed" | "running" | "exited";
	exitCode?: number;
	output: string;
	truncated?: boolean;
}

const ANSI_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escape sequences for model consumption
	/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><~]|[\u001b]\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

function stripAnsi(text: string): string {
	return text.replace(ANSI_RE, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function truncateHeadTail(text: string, maxChars: number): { text: string; truncated: boolean } {
	if (text.length <= maxChars) return { text, truncated: false };
	const head = Math.floor(maxChars * 0.4);
	const tail = maxChars - head;
	const omitted = text.length - head - tail;
	return {
		text: `${text.slice(0, head)}\n... [${omitted} chars truncated] ...\n${text.slice(-tail)}`,
		truncated: true,
	};
}

const BUFFER_SIZE = 200_000;
interface Terminal {
	info: TerminalInfo;
	buffer: string;
	seq: number;
	pending: string;
	pty?: ReturnType<TerminalSpawn>;
	flushTimer?: ReturnType<typeof setTimeout>;
	saveTimer?: ReturnType<typeof setTimeout>;
	listeners: Set<(event: TerminalEvent) => void>;
	ended: boolean;
	ptyExited?: boolean;
	history?: Promise<void>;
	readCursor?: number;
	activeSentinel?: string;
	agentWaiters?: Set<() => void>;
}
function dimension(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) throw new RequestError("bad_request", "Terminal dimensions must be finite numbers");
	return Math.max(min, Math.min(max, Math.floor(value)));
}

export class TerminalManager {
	private readonly terminals = new Map<string, Terminal>();
	private readonly globalListeners = new Set<(event: GlobalEvent) => void>();
	private readonly directory: string;
	private readonly kills = new Set<Promise<void>>();
	private disposed = false;
	private readonly historyWrites = new Set<Promise<void>>();
	constructor(
		argonHome: string,
		private readonly spawnPty?: TerminalSpawn,
		private readonly env = process.env,
		private readonly platform = process.platform,
	) {
		this.directory = join(argonHome, "terminals");
		this.restore();
	}
	get available(): boolean {
		return Boolean(this.spawnPty);
	}
	requireAvailable(): void {
		if (!this.available)
			throw new RequestError("internal", "Terminal support unavailable: @lydell/node-pty could not be loaded");
		if (this.disposed) throw new RequestError("conflict", "Terminal manager is shutting down");
	}
	onGlobalEvent(listener: (event: GlobalEvent) => void): () => void {
		this.globalListeners.add(listener);
		return () => this.globalListeners.delete(listener);
	}
	private changed(cwd: string): void {
		for (const listener of this.globalListeners) {
			try {
				listener({ type: "terminals_changed", cwd });
			} catch {}
		}
	}
	list(cwd?: string): TerminalInfo[] {
		this.requireAvailable();
		return [...this.terminals.values()]
			.map((t) => ({ ...t.info }))
			.filter((t) => cwd === undefined || t.cwd === cwd)
			.sort((a, b) => a.createdAt - b.createdAt);
	}
	create(cwd: string, cols: number, rows: number): TerminalInfo {
		const t = this.spawnTerminalSync({ cwd, cols, rows });
		return { ...t.info };
	}

	private validateCwd(cwd: string): void {
		try {
			if (typeof cwd !== "string" || !statSync(cwd).isDirectory()) throw new Error();
		} catch {
			throw new RequestError("bad_request", "cwd must be an existing directory");
		}
	}

	private buildPtyEnv(): Record<string, string> {
		// Desktop and resident-service bootstrap already install the resolved login environment.
		const env: Record<string, string> = {};
		for (const [key, value] of Object.entries(this.env)) {
			if (value !== undefined && !/^(ARGON_|ELECTRON_)/i.test(key)) env[key] = value;
		}
		env.TERM = "xterm-256color";
		env.COLORTERM = "truecolor";
		return env;
	}

	private resolveShellCandidates(cwd: string, env: Record<string, string>): { shell: string; name: string }[] {
		const shells =
			this.platform === "win32"
				? ["powershell.exe", this.env.COMSPEC || "cmd.exe"]
				: [this.env.SHELL, "/bin/bash", "/bin/sh"];
		const resolved: { shell: string; name: string }[] = [];
		for (const candidate of new Set(shells)) {
			if (!candidate) continue;
			let shell = candidate;
			// POSIX fork/exec errors can arrive after spawn returns, so check before spawning.
			if (this.platform !== "win32") {
				const paths = isAbsolute(shell)
					? [shell]
					: shell.includes("/")
						? [resolve(cwd, shell)]
						: (env.PATH ?? "/usr/bin:/bin").split(delimiter).map((dir) => resolve(cwd, dir, shell));
				const executable = paths.find((path) => {
					try {
						accessSync(path, constants.X_OK);
						return statSync(path).isFile();
					} catch {
						return false;
					}
				});
				if (!executable) continue;
				shell = executable;
			}
			resolved.push({ shell, name: basename(shell) });
		}
		return resolved;
	}

	private registerPtyTerminal(
		pty: ReturnType<TerminalSpawn>,
		options: {
			cwd: string;
			cols: number;
			rows: number;
			title: string;
			owner?: "user" | "agent";
			sessionId?: string;
			sandboxed?: boolean;
		},
	): Terminal {
		const info: TerminalInfo = {
			terminalId: randomUUID(),
			cwd: options.cwd,
			title: options.title,
			status: "running",
			cols: options.cols,
			rows: options.rows,
			createdAt: Date.now(),
			...(options.owner ? { owner: options.owner } : {}),
			...(options.sessionId ? { sessionId: options.sessionId } : {}),
			...(options.sandboxed !== undefined ? { sandboxed: options.sandboxed } : {}),
		};
		if (options.owner !== "agent") {
			try {
				info.title = (pty.process && basename(pty.process)) || options.title;
			} catch {}
		}
		const t: Terminal = { info, pty, buffer: "", seq: 0, pending: "", listeners: new Set(), ended: false };
		this.terminals.set(info.terminalId, t);
		pty.on?.("error", (error) => {
			// node-pty's POSIX socket also reports normal EOF as EIO and transient reads as
			// EAGAIN. Its own listener ignores these, but ours still receives them.
			// Leave completion to onExit so the real exit code is preserved.
			const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
			if (this.platform !== "win32" && (code === "EIO" || code === "EAGAIN")) return;
			log.warn("Terminal PTY error");
			void this.kill(t);
			this.finish(t);
		});
		pty.onData((data) => {
			if (t.ended || !this.terminals.has(info.terminalId)) return;
			t.seq += data.length;
			t.buffer = (t.buffer + data).slice(-BUFFER_SIZE);
			t.pending += data;
			if (Buffer.byteLength(t.pending, "utf8") >= 64 * 1024) this.flush(t);
			else t.flushTimer ??= setTimeout(() => this.flush(t), 16);
			t.saveTimer ??= setTimeout(() => {
				t.saveTimer = undefined;
				this.save(t);
			}, 2000);
			if (t.agentWaiters) {
				for (const notify of t.agentWaiters) notify();
			}
		});
		pty.onExit(({ exitCode, signal }) => {
			t.ptyExited = true;
			this.finish(t, exitCode, signal);
		});
		this.save(t);
		this.changed(options.cwd);
		return t;
	}

	private spawnTerminalSync(options: { cwd: string; cols: number; rows: number }): Terminal {
		this.requireAvailable();
		this.validateCwd(options.cwd);
		const cols = dimension(options.cols, 2, 1000);
		const rows = dimension(options.rows, 1, 500);
		const owned = this.list(options.cwd);
		if (owned.length >= 20) {
			const oldest = owned.find((t) => t.restored);
			if (!oldest)
				throw new RequestError("conflict", "At most 20 terminals are allowed per cwd; close a terminal first");
			this.close(oldest.terminalId);
		}
		const env = this.buildPtyEnv();
		const candidates = this.resolveShellCandidates(options.cwd, env);
		let pty: ReturnType<TerminalSpawn> | undefined;
		let shellName = "shell";
		for (const candidate of candidates) {
			try {
				pty = this.spawnPty!(candidate.shell, this.platform === "win32" ? [] : ["-l"], {
					cwd: options.cwd,
					cols,
					rows,
					env,
					name: "xterm-256color",
				});
				shellName = candidate.name;
				break;
			} catch {}
		}
		if (!pty) throw new RequestError("internal", "Could not start the terminal login shell");
		return this.registerPtyTerminal(pty, { cwd: options.cwd, cols, rows, title: shellName });
	}

	private async spawnAgentTerminal(options: {
		sessionId: string;
		cwd: string;
		sandboxed: boolean;
		sandboxWrap?: (cmd: string) => Promise<string>;
	}): Promise<Terminal> {
		this.requireAvailable();
		this.validateCwd(options.cwd);
		const agentOwned = [...this.terminals.values()].filter(
			(t) => t.info.owner === "agent" && t.info.sessionId === options.sessionId,
		);
		if (agentOwned.length >= 8) {
			const disposable = agentOwned.find((t) => t.info.status === "exited" || !t.info.busy);
			if (!disposable) {
				throw new RequestError("conflict", "At most 8 agent terminals are allowed per session");
			}
			this.close(disposable.info.terminalId);
		}
		const env = this.buildPtyEnv();
		const candidates = this.resolveShellCandidates(options.cwd, env);
		let pty: ReturnType<TerminalSpawn> | undefined;
		if (options.sandboxed && options.sandboxWrap && this.platform !== "win32") {
			const first = candidates[0];
			if (!first) throw new RequestError("internal", "Could not find a shell for sandboxed terminal");
			const wrapped = await options.sandboxWrap(`exec ${JSON.stringify(first.shell)} -i`);
			delete env.BASH_ENV;
			delete env.ENV;
			pty = this.spawnPty!("/bin/sh", ["-c", wrapped], {
				cwd: options.cwd,
				cols: 120,
				rows: 30,
				env,
				name: "xterm-256color",
			});
		} else {
			for (const candidate of candidates) {
				try {
					pty = this.spawnPty!(candidate.shell, this.platform === "win32" ? [] : ["-l"], {
						cwd: options.cwd,
						cols: 120,
						rows: 30,
						env,
						name: "xterm-256color",
					});
					break;
				} catch {}
			}
		}
		if (!pty) throw new RequestError("internal", "Could not start the agent terminal shell");
		const existingCount = [...this.terminals.values()].filter(
			(t) => t.info.owner === "agent" && t.info.sessionId === options.sessionId,
		).length;
		const title = existingCount === 0 ? "Agent" : `Agent #${existingCount + 1}`;
		return this.registerPtyTerminal(pty, {
			cwd: options.cwd,
			cols: 120,
			rows: 30,
			title,
			owner: "agent",
			sessionId: options.sessionId,
			sandboxed: options.sandboxed,
		});
	}

	private readSliceFromCursor(t: Terminal, cursor: number): string {
		const bufferStart = t.seq - t.buffer.length;
		const offset = Math.max(0, cursor - bufferStart);
		return t.buffer.slice(offset);
	}

	private formatAgentOutput(
		raw: string,
		sentinel: string | undefined,
		maxOutputChars: number,
	): { output: string; truncated: boolean } {
		let cleaned = stripAnsi(raw);
		if (sentinel) {
			cleaned = cleaned
				.split("\n")
				.filter((line) => !line.includes(sentinel))
				.join("\n");
		}
		const trimmed = cleaned.trim();
		const { text, truncated } = truncateHeadTail(trimmed, maxOutputChars);
		return { output: text, truncated };
	}

	private waitForSentinelOrYield(
		t: Terminal,
		startCursor: number,
		sentinel: string | undefined,
		yieldMs: number,
		signal?: AbortSignal,
	): Promise<{ exitCode?: number }> {
		const pattern = sentinel ? new RegExp(`${sentinel}(\\d+)__`) : undefined;
		const check = (): { done: boolean; exitCode?: number } => {
			if (pattern) {
				const slice = this.readSliceFromCursor(t, startCursor);
				const match = pattern.exec(slice);
				if (match) return { done: true, exitCode: Number(match[1]) };
			}
			if (t.ended) return { done: true, exitCode: t.info.exitCode };
			return { done: false };
		};

		const initial = check();
		if (initial.done) return Promise.resolve({ exitCode: initial.exitCode });

		return new Promise((resolve) => {
			t.agentWaiters ??= new Set();
			let settled = false;
			const finishWait = (exitCode?: number) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				signal?.removeEventListener("abort", onAbort);
				t.agentWaiters?.delete(onData);
				resolve({ exitCode });
			};
			const onData = () => {
				const res = check();
				if (res.done) finishWait(res.exitCode);
			};
			const onAbort = () => finishWait();
			const timer = setTimeout(() => finishWait(), yieldMs);
			t.agentWaiters.add(onData);
			if (signal?.aborted) {
				onAbort();
				return;
			}
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	async runAgentCommand(options: {
		sessionId: string;
		cwd: string;
		command: string;
		yieldMs?: number;
		maxOutputChars?: number;
		sandboxWrap?: (cmd: string) => Promise<string>;
		sandboxed: boolean;
		signal?: AbortSignal;
	}): Promise<AgentExecResult> {
		this.requireAvailable();
		const yieldMs = Math.max(500, Math.min(60_000, Math.floor(options.yieldMs ?? 10_000)));
		const maxOutputChars = Math.max(1_000, Math.min(100_000, Math.floor(options.maxOutputChars ?? 16_000)));
		let t = [...this.terminals.values()].find(
			(item) =>
				item.info.owner === "agent" &&
				item.info.sessionId === options.sessionId &&
				item.info.cwd === options.cwd &&
				Boolean(item.info.sandboxed) === options.sandboxed &&
				item.info.status === "running" &&
				!item.info.busy,
		);
		if (!t) {
			t = await this.spawnAgentTerminal({
				sessionId: options.sessionId,
				cwd: options.cwd,
				sandboxed: options.sandboxed,
				sandboxWrap: options.sandboxWrap,
			});
		}
		const token = randomUUID().replace(/-/g, "").slice(0, 12);
		const sentinel = `__ARGON_DONE_${token}__`;
		const startCursor = t.seq;
		t.info.busy = true;
		t.activeSentinel = sentinel;
		t.readCursor = startCursor;
		this.changed(t.info.cwd);

		const line =
			this.platform === "win32"
				? `${options.command}\r\nWrite-Host "${sentinel}$LASTEXITCODE__"\r\n`
				: `${options.command}\nprintf '\\n${sentinel}%d__\\n' $?\n`;
		try {
			t.pty!.write(line);
		} catch {
			t.info.busy = false;
			t.activeSentinel = undefined;
			this.changed(t.info.cwd);
			throw new RequestError("conflict", "Could not write command to agent terminal");
		}

		const { exitCode } = await this.waitForSentinelOrYield(t, startCursor, sentinel, yieldMs, options.signal);
		const raw = this.readSliceFromCursor(t, startCursor);
		t.readCursor = t.seq;
		const { output, truncated } = this.formatAgentOutput(raw, sentinel, maxOutputChars);

		if (exitCode !== undefined || t.ended) {
			t.info.busy = false;
			t.activeSentinel = undefined;
			this.changed(t.info.cwd);
			return {
				terminalId: t.info.terminalId,
				status: t.ended && exitCode === undefined ? "exited" : "completed",
				...(exitCode !== undefined ? { exitCode } : {}),
				output,
				...(truncated ? { truncated } : {}),
			};
		}

		return {
			terminalId: t.info.terminalId,
			status: "running",
			output,
			...(truncated ? { truncated } : {}),
		};
	}

	async writeAgentStdin(options: {
		sessionId: string;
		terminalId: string;
		chars?: string;
		yieldMs?: number;
		maxOutputChars?: number;
		signal?: AbortSignal;
	}): Promise<AgentExecResult> {
		const t = this.require(options.terminalId);
		if (t.info.owner !== "agent" || t.info.sessionId !== options.sessionId) {
			throw new RequestError("bad_request", "Terminal does not belong to this session");
		}
		const yieldMs = Math.max(500, Math.min(60_000, Math.floor(options.yieldMs ?? 5_000)));
		const maxOutputChars = Math.max(1_000, Math.min(100_000, Math.floor(options.maxOutputChars ?? 16_000)));
		const startCursor = t.readCursor ?? t.seq;
		if (options.chars !== undefined && options.chars.length > 0) {
			if (t.info.status === "exited") throw new RequestError("conflict", "Terminal has exited");
			try {
				t.pty!.write(options.chars);
			} catch {
				throw new RequestError("conflict", "Could not write to agent terminal");
			}
		}

		const { exitCode } = await this.waitForSentinelOrYield(t, startCursor, t.activeSentinel, yieldMs, options.signal);
		const raw = this.readSliceFromCursor(t, startCursor);
		t.readCursor = t.seq;
		const { output, truncated } = this.formatAgentOutput(raw, t.activeSentinel, maxOutputChars);

		if (exitCode !== undefined || t.ended) {
			t.info.busy = false;
			t.activeSentinel = undefined;
			this.changed(t.info.cwd);
			return {
				terminalId: t.info.terminalId,
				status: t.ended && exitCode === undefined ? "exited" : "completed",
				...(exitCode !== undefined ? { exitCode } : {}),
				output,
				...(truncated ? { truncated } : {}),
			};
		}

		return {
			terminalId: t.info.terminalId,
			status: "running",
			output,
			...(truncated ? { truncated } : {}),
		};
	}

	getTerminalInfo(id: string): TerminalInfo | undefined {
		const t = this.terminals.get(id);
		return t ? { ...t.info } : undefined;
	}

	closeSessionAgentTerminals(sessionId: string): void {
		for (const t of [...this.terminals.values()]) {
			if (t.info.owner === "agent" && t.info.sessionId === sessionId) {
				this.close(t.info.terminalId);
			}
		}
	}
	private require(id: string): Terminal {
		this.requireAvailable();
		const t = this.terminals.get(id);
		if (!t) throw new RequestError("not_found", "Unknown terminal");
		return t;
	}
	subscribe(id: string, listener: (event: TerminalEvent) => void): () => void {
		const t = this.require(id);
		t.listeners.add(listener);
		return () => t.listeners.delete(listener);
	}
	attach(id: string, sinceSeq?: number): MethodResult<"terminal.attach"> {
		const t = this.require(id);
		this.flush(t);
		const start = t.seq - t.buffer.length;
		const reset = sinceSeq === undefined || !Number.isInteger(sinceSeq) || sinceSeq < start || sinceSeq > t.seq;
		return { info: { ...t.info }, data: reset ? t.buffer : t.buffer.slice(sinceSeq! - start), seq: t.seq, reset };
	}
	write(id: string, data: string): void {
		const t = this.require(id);
		if (t.info.status === "exited") throw new RequestError("conflict", "Terminal has exited");
		if (typeof data !== "string") throw new RequestError("bad_request", "Terminal input must be a string");
		try {
			t.pty!.write(data);
		} catch {
			throw new RequestError("conflict", "Could not write to terminal");
		}
	}
	resize(id: string, cols: number, rows: number): void {
		const t = this.require(id);
		cols = dimension(cols, 2, 1000);
		rows = dimension(rows, 1, 500);
		try {
			if (t.info.status === "running") t.pty?.resize(cols, rows);
		} catch {
			throw new RequestError("conflict", "Could not resize terminal");
		}
		t.info.cols = cols;
		t.info.rows = rows;
		t.saveTimer ??= setTimeout(() => {
			t.saveTimer = undefined;
			this.save(t);
		}, 2000);
	}
	close(id: string): void {
		this.requireAvailable();
		const t = this.terminals.get(id);
		if (!t) return;
		this.terminals.delete(id);
		clearTimeout(t.flushTimer);
		clearTimeout(t.saveTimer);
		t.listeners.clear();
		void this.kill(t);
		this.queueHistory(t, async () => {
			await rm(this.path(id), { force: true });
		});
		this.changed(t.info.cwd);
	}
	private emit(t: Terminal, event: TerminalEvent): void {
		for (const listener of t.listeners) {
			try {
				listener(event);
			} catch {}
		}
	}
	private flush(t: Terminal): void {
		clearTimeout(t.flushTimer);
		t.flushTimer = undefined;
		if (!t.pending) return;
		const data = t.pending;
		t.pending = "";
		this.emit(t, { type: "output", terminalId: t.info.terminalId, seq: t.seq, data });
	}
	private finish(t: Terminal, exitCode?: number, signal?: number): void {
		if (t.ended) return;
		t.ended = true;
		t.info.busy = false;
		this.flush(t);
		t.info.status = "exited";
		t.info.exitCode = exitCode;
		clearTimeout(t.saveTimer);
		t.saveTimer = undefined;
		if (t.agentWaiters) {
			for (const notify of t.agentWaiters) notify();
		}
		if (!this.terminals.has(t.info.terminalId)) return;
		this.emit(t, { type: "exit", terminalId: t.info.terminalId, exitCode, signal });
		this.save(t);
		this.changed(t.info.cwd);
	}
	private kill(t: Terminal): Promise<void> {
		if (!t.pty || t.info.status !== "running") return Promise.resolve();
		try {
			t.pty.kill(this.platform === "win32" ? undefined : "SIGHUP");
		} catch {}
		if (this.platform === "win32") return Promise.resolve();
		const pending = new Promise<void>((resolve) => {
			setTimeout(() => {
				if (!t.ptyExited) {
					try {
						t.pty?.kill("SIGKILL");
					} catch {}
				}
				resolve();
			}, 2000);
		});
		this.kills.add(pending);
		void pending.then(() => this.kills.delete(pending));
		return pending;
	}
	private path(id: string): string {
		return join(this.directory, `${id}.json`);
	}
	private queueHistory(t: Terminal, operation: () => Promise<void>): void {
		const pending = (t.history ?? Promise.resolve()).then(operation).catch(() => {
			log.warn("Could not update terminal history");
		});
		t.history = pending;
		this.historyWrites.add(pending);
		void pending.then(() => this.historyWrites.delete(pending));
	}
	private save(t: Terminal): void {
		this.queueHistory(t, async () => {
			if (!this.terminals.has(t.info.terminalId)) return;
			const path = this.path(t.info.terminalId);
			const tmp = `${path}.tmp`;
			const data = JSON.stringify({ info: t.info, buffer: t.buffer, seq: t.seq });
			try {
				await mkdir(this.directory, { recursive: true, mode: 0o700 });
				await chmod(this.directory, 0o700);
				await writeFile(tmp, data, { mode: 0o600 });
				await chmod(tmp, 0o600);
				await rename(tmp, path);
			} finally {
				await rm(tmp, { force: true });
			}
		});
	}
	private restore(): void {
		let files: string[];
		try {
			files = readdirSync(this.directory);
		} catch {
			return;
		}
		for (const file of files) {
			if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
			try {
				const { info, buffer, seq } = JSON.parse(readFileSync(join(this.directory, file), "utf8"));
				if (
					!info ||
					`${info.terminalId}.json` !== file ||
					typeof info.cwd !== "string" ||
					typeof info.title !== "string" ||
					!Number.isFinite(info.createdAt) ||
					!Number.isInteger(seq) ||
					typeof buffer !== "string" ||
					seq < buffer.length
				)
					continue;
				const restored: TerminalInfo = {
					terminalId: info.terminalId,
					cwd: info.cwd,
					title: info.title,
					createdAt: info.createdAt,
					cols: dimension(info.cols, 2, 1000),
					rows: dimension(info.rows, 1, 500),
					status: "exited",
					restored: true,
					exitCode: typeof info.exitCode === "number" ? info.exitCode : undefined,
				};
				this.terminals.set(info.terminalId, {
					info: restored,
					buffer: buffer.slice(-BUFFER_SIZE),
					seq,
					pending: "",
					listeners: new Set(),
					ended: true,
				});
			} catch {
				log.warn("Ignoring invalid terminal history");
			}
		}
		const counts = new Map<string, number>();
		for (const t of [...this.terminals.values()].sort((a, b) => b.info.createdAt - a.info.createdAt)) {
			const count = (counts.get(t.info.cwd) ?? 0) + 1;
			counts.set(t.info.cwd, count);
			if (count > 20) {
				this.terminals.delete(t.info.terminalId);
				try {
					rmSync(this.path(t.info.terminalId), { force: true });
				} catch {}
			}
		}
	}
	async dispose(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;
		for (const t of this.terminals.values()) {
			this.flush(t);
			clearTimeout(t.saveTimer);
			void this.kill(t);
			this.save(t);
		}
		await Promise.all(this.kills);
		for (const t of this.terminals.values()) {
			this.finish(t);
			this.save(t);
			t.listeners.clear();
		}
		await Promise.all(this.historyWrites);
		this.globalListeners.clear();
	}
}
