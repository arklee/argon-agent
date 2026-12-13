import { randomInt } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { ExecProcess, PermissionMode } from "@argon/shared";

import { log } from "./log.ts";
import { TerminalText } from "./terminal-text.ts";

export interface ExecLaunch {
	mode: PermissionMode;
	escalated: boolean;
	tty: boolean;
}

export interface ExecResult {
	output: string;
	wall_time_seconds: number;
	exit_code?: number;
	session_id?: number;
	chunk_id?: string;
	original_token_count?: number;
}

interface Options {
	yield_time_ms?: number;
	max_output_tokens?: number;
}

type Run = (
	signal: AbortSignal,
	onData: (chunk: Buffer) => void,
	setInput: (write: (data: string) => void) => void,
) => Promise<{ exitCode: number | null }>;
const CLEANUP_WAIT = 2000;
const MAX_PROCESSES = 64;
const PROTECTED = 8;
const MAX_TOMBSTONES = 256;
const RETENTION = 10 * 60_000;
const CAPACITY = 1024 * 1024;

// A byte ring bounds both memory and append cost even for many tiny writes.
class Output {
	private readonly ring = Buffer.allocUnsafe(CAPACITY);
	private readonly decoder = new StringDecoder("utf8");
	private bytes = 0;
	// A final peek flushes any partial UTF-8 sequence left by a previous poll.
	private finalText?: string;

	get unreadBytes() {
		return this.bytes;
	}

	append(chunk: Buffer) {
		this.bytes += chunk.length;
		if (chunk.length > CAPACITY) chunk = chunk.subarray(-CAPACITY);
		const start = (this.bytes - chunk.length) % CAPACITY;
		const written = chunk.copy(this.ring, start);
		if (written < chunk.length) chunk.copy(this.ring, 0, written);
	}

	peek(tokens: number) {
		this.finalText ??= this.decode(true);
		return this.tail(this.finalText, tokens);
	}

	drain(tokens: number, done: boolean) {
		const result = this.tail(this.finalText ?? this.decode(done), tokens);
		this.bytes = 0;
		this.finalText = undefined;
		return result;
	}

	private decode(done: boolean) {
		const bytes = this.bytes;
		const offset = bytes % CAPACITY;
		const overflow = bytes > CAPACITY;
		let data: Buffer = overflow
			? Buffer.concat([this.ring.subarray(offset), this.ring.subarray(0, offset)])
			: this.ring.subarray(0, bytes);
		if (overflow) {
			this.decoder.end(); // any pending prefix belongs to the discarded data
			data = utf8Tail(data, 0);
		}
		return done ? this.decoder.end(data) : this.decoder.write(data);
	}

	private tail(output: string, tokens: number): Pick<ExecResult, "output" | "original_token_count"> {
		const bytes = this.unreadBytes;
		const overflow = bytes > CAPACITY;
		const budget = 4 * Math.min(CAPACITY / 4, Math.max(1, Math.floor(tokens) || 1));
		const size = Buffer.byteLength(output);
		if (!overflow && size <= budget) return { output };
		const tail = size > budget ? utf8Tail(Buffer.from(output), size - budget).toString() : output;
		return {
			output: `[output truncated; showing tail]\n${tail}`,
			original_token_count: Math.ceil(Math.max(bytes, size) / 4),
		};
	}
}

function utf8Tail(data: Buffer, start: number) {
	while (start < data.length && ((data[start] ?? 0) & 0xc0) === 0x80) start++;
	return data.subarray(start);
}

function prunedMessage(id: number) {
	return `Process ${id} was stopped to make room for new commands`;
}
export class UnknownProcessError extends Error {}

type Tombstone = "pruned" | "stopped" | "delivered" | "stopped_all";

class Entry {
	lastUsed = 0;
	write?: (data: string) => void;
	readonly terminal?: TerminalText;
	constructor(readonly launch?: ExecLaunch) {
		if (launch?.tty) this.terminal = new TerminalText((chunk) => this.output.append(chunk), CAPACITY);
	}
	readonly startedAt = Date.now();
	command?: { toolCallId: string; cmd: string; max_output_tokens?: number };
	preview = "";
	background = false;
	userStopped = false;
	completion?: ExecResult & { truncated?: true; more?: string };
	notified?: Pick<ExecResult, "wall_time_seconds" | "exit_code">;
	readonly controller = new AbortController();
	readonly output = new Output();
	readonly id = randomInt(1, 2 ** 47);
	finish?: { code: number } | { error: unknown };
	cancelCode?: number;
	wake?: (error?: Error) => void;
	expiry?: NodeJS.Timeout;

	cancel(code: number) {
		if (this.finish || this.controller.signal.aborted) return;
		this.cancelCode = code;
		this.controller.abort();
	}
}

/** One owner per session. Run must settle only after its process tree and sandbox have been cleaned up. */
export class ExecSessionManager {
	private readonly records = new Map<number, Entry>();
	private readonly completed = new Set<Entry>();
	private readonly active = new Set<Promise<void>>();
	private usage = 0;
	private disposed = false;
	private readonly tombstones = new Map<number, Tombstone>();
	private briefingFingerprint?: string;

	constructor(
		private readonly onActivityChanged: () => void,
		private readonly onProcess?: (toolCallId: string, process: ExecProcess, command: string) => void,
	) {}

	get hasActive() {
		return this.active.size !== 0;
	}

	*liveProcesses() {
		for (const entry of this.records.values()) {
			if (entry.background && entry.command && !entry.finish && !entry.userStopped)
				yield { command: entry.command.cmd, toolCallId: entry.command.toolCallId, process: this.processState(entry) };
		}
	}

	invalidateBriefing() {
		this.briefingFingerprint = undefined;
	}

	takeBriefing() {
		const shells = [];
		for (const entry of this.records.values()) {
			if (!entry.background || !entry.command || entry.userStopped || (entry.finish && !entry.completion)) continue;
			shells.push({ id: entry.id, cmd: entry.command.cmd, exitCode: entry.completion?.exit_code });
		}
		const fingerprint = JSON.stringify(shells.map(({ id, exitCode }) => [id, exitCode]));
		if (this.briefingFingerprint === fingerprint) return;
		this.briefingFingerprint = fingerprint;
		return shells.length ? shells : undefined;
	}

	get hasCompletions() {
		return [...this.completed].some((entry) => entry.completion);
	}

	/** Claim only exits that weren't already consumed by a concurrent tool call. */
	takeCompletions() {
		const batch = [];
		for (const entry of this.completed) {
			if (!entry.completion || !entry.command) continue;
			batch.push({ session_id: entry.id, command: entry.command.cmd, ...entry.completion });
			if (entry.completion.truncated) {
				const { wall_time_seconds, exit_code } = entry.completion;
				entry.notified = { wall_time_seconds, exit_code };
				entry.completion = undefined;
				this.scheduleExpiry(entry);
			} else {
				this.remember(entry.id, "delivered");
				this.remove(entry);
			}
		}
		return batch;
	}

	stop(id: number) {
		const entry = this.records.get(id);
		if (!entry) {
			if (this.tombstones.has(id)) return;
			throw new UnknownProcessError(`Unknown process ${id}`);
		}
		if (!entry.background || entry.finish || entry.userStopped) return;
		this.remember(id, "stopped");
		entry.userStopped = true;
		entry.cancel(143);
	}

	private remember(id: number, reason: Tombstone) {
		this.tombstones.set(id, reason);
		if (this.tombstones.size > MAX_TOMBSTONES) this.tombstones.delete(this.tombstones.keys().next().value!);
	}

	private publish(entry: Entry, output: string, stopped = false) {
		if (!entry.command || !entry.background) return;
		const combined = entry.preview + output;
		entry.preview = combined.length > 40000 ? `[output truncated; showing tail]\n${combined.slice(-40000)}` : combined;
		this.onProcess?.(entry.command.toolCallId, this.processState(entry, stopped), entry.command.cmd);
	}

	private processState(entry: Entry, stopped = false): ExecProcess {
		const exitCode = entry.finish && "code" in entry.finish ? entry.finish.code : undefined;
		const status =
			stopped || entry.cancelCode === 143
				? "stopped"
				: !entry.finish
					? "running"
					: exitCode === 0
						? "exited"
						: "failed";
		return {
			id: entry.id,
			startedAt: entry.startedAt,
			status,
			output: entry.preview,
			...(exitCode !== undefined ? { exitCode } : {}),
			...(status !== "running" ? { durationMs: Date.now() - entry.startedAt } : {}),
		};
	}

	lookupLaunch(id: number) {
		return this.records.get(id)?.launch;
	}

	private prune() {
		if (this.records.size < MAX_PROCESSES) return;
		const candidates = [...this.records.values()].sort((a, b) => a.lastUsed - b.lastUsed).slice(0, -PROTECTED);
		const victim = candidates.find((e) => e.finish) ?? candidates[0]!;
		this.remove(victim);
		if (victim.finish) {
			if (victim.completion) log.warn("Evicting pending background shell completion", { id: victim.id });
			return;
		}
		this.remember(victim.id, "pruned");
		victim.wake?.(new Error(prunedMessage(victim.id)));
		victim.cancel(143);
		victim.terminal?.flush(true);
		this.publish(victim, victim.output.drain(victim.command?.max_output_tokens ?? 10_000, true).output, true);
	}

	async start(
		run: Run,
		options: Options,
		signal?: AbortSignal,
		command?: Entry["command"],
		launch?: ExecLaunch,
	): Promise<ExecResult> {
		signal?.throwIfAborted();
		if (this.disposed) throw new Error("Exec session manager disposed");
		this.prune();
		let entry = new Entry(launch);
		while (this.records.has(entry.id) || this.tombstones.has(entry.id)) entry = new Entry(launch);
		entry.lastUsed = ++this.usage;
		entry.command = command;
		this.records.set(entry.id, entry);
		// Register cleanup before entering injected code (including synchronous failures or stopAll).
		const task = Promise.resolve().then(async () => {
			try {
				entry.controller.signal.throwIfAborted();
				const result = await run(
					entry.controller.signal,
					(chunk) => {
						if (!entry.finish && this.records.get(entry.id) === entry) (entry.terminal ?? entry.output).append(chunk);
					},
					(write) => {
						entry.write = write;
					},
				);
				entry.finish = { code: entry.cancelCode ?? result.exitCode ?? -1 };
			} catch (error) {
				entry.finish = entry.cancelCode === undefined ? { error } : { code: entry.cancelCode };
			} finally {
				entry.write = undefined;
				entry.terminal?.flush(true);
				this.active.delete(task);
				if (this.records.get(entry.id) === entry) {
					if (entry.wake) entry.wake();
					else this.retain(entry);
				}
				if (!this.hasActive || entry.completion) this.onActivityChanged();
			}
		});
		this.active.add(task);
		const result = this.wait(entry, options, true, signal);
		if (this.active.size === 1) this.onActivityChanged();
		return result;
	}

	async poll(
		input: Options & { session_id: number; chars?: string; terminate?: boolean },
		signal?: AbortSignal,
	): Promise<ExecResult> {
		signal?.throwIfAborted();
		const entry = this.records.get(input.session_id);
		if (!entry) {
			const id = input.session_id;
			switch (this.tombstones.get(id)) {
				case "pruned":
					throw new Error(prunedMessage(id));
				case "stopped":
					throw new Error(`Process ${id} was stopped by the user`);
				case "delivered":
					throw new Error(`Process ${id} already exited; its result was delivered in a background shell completion`);
				case "stopped_all":
					throw new Error(`Process ${id} was stopped when shell tools were turned off`);
				default:
					throw new Error(`Unknown or expired exec session ${id}`);
			}
		}
		if (input.chars && !entry.launch?.tty) throw new Error("Pipe commands do not support stdin");
		if (entry.wake) {
			if (!input.terminate) throw new Error("Exec session already being polled");
			entry.wake(new Error("Poll interrupted by termination"));
		}
		if (input.chars && !input.terminate) {
			if (!entry.write || entry.finish || entry.cancelCode) throw new Error("PTY input is unavailable");
			entry.write(input.chars);
		}
		entry.lastUsed = ++this.usage;
		const result = this.wait(entry, input, false, signal, !!input.chars);
		if (input.terminate) entry.cancel(143);
		return result;
	}

	private wait(
		entry: Entry,
		options: Options,
		initial: boolean,
		signal?: AbortSignal,
		writing = false,
	): Promise<ExecResult> {
		const started = performance.now();
		const delay =
			initial || writing
				? Math.min(30_000, Math.max(250, options.yield_time_ms ?? (writing ? 250 : 10_000)))
				: Math.min(300_000, Math.max(5000, options.yield_time_ms ?? 10_000));
		return new Promise((resolve, reject) => {
			const abort = () => {
				wake(new Error("Exec request aborted"));
				if (initial) {
					this.remove(entry);
					entry.cancel(143);
				}
			};
			const wake = (error?: Error) => {
				clearTimeout(timer);
				entry.controller.signal.removeEventListener("abort", awaitCleanup);
				signal?.removeEventListener("abort", abort);
				entry.wake = undefined;
				if (error) return reject(error);
				if (!entry.finish && entry.cancelCode !== undefined) {
					return reject(
						new Error(`Exec session ${entry.id} still terminating: cleanup timed out; poll again for final output`),
					);
				}
				if (entry.finish) {
					this.remove(entry);
					const retained = entry.notified ?? entry.completion;
					if (retained) {
						// The final preview was already published at exit. Poll only the unread bytes.
						if (entry.notified) this.remember(entry.id, "delivered");
						const chunk = entry.output.drain(options.max_output_tokens ?? 10_000, true);
						if ("error" in entry.finish) chunk.output += String(entry.finish.error);
						return resolve({ ...chunk, exit_code: retained.exit_code, wall_time_seconds: retained.wall_time_seconds });
					}
					if ("error" in entry.finish) {
						this.publish(entry, String(entry.finish.error));
						return reject(entry.finish.error);
					}
				} else {
					entry.terminal?.flush(false);
					entry.background = true;
				}
				const chunk = entry.output.drain(options.max_output_tokens ?? 10_000, !!entry.finish);
				this.publish(entry, chunk.output);
				resolve({
					...chunk,
					wall_time_seconds: (performance.now() - started) / 1000,
					...(entry.finish ? { exit_code: entry.finish.code } : { session_id: entry.id }),
				});
			};
			// Cancellation starts its own bounded wait. Only runner settlement can consume the tail.
			let timer: NodeJS.Timeout;
			const awaitCleanup = () => {
				clearTimeout(timer);
				timer = setTimeout(wake, CLEANUP_WAIT);
			};
			if (entry.controller.signal.aborted) awaitCleanup();
			else {
				timer = setTimeout(wake, delay);
				entry.controller.signal.addEventListener("abort", awaitCleanup, { once: true });
			}
			entry.wake = wake;
			signal?.addEventListener("abort", abort, { once: true });
			if (entry.finish) wake();
		});
	}

	private scheduleExpiry(entry: Entry) {
		entry.expiry = setTimeout(() => this.remove(entry), RETENTION).unref();
	}

	private retain(entry: Entry) {
		if (entry.userStopped) {
			this.remove(entry);
			this.publish(entry, entry.output.drain(entry.command?.max_output_tokens ?? 10_000, true).output);
			return;
		}
		if (entry.command && entry.finish && this.onProcess) {
			const chunk = entry.output.peek(entry.command.max_output_tokens ?? 10_000);
			if ("error" in entry.finish) chunk.output += String(entry.finish.error);
			entry.completion = {
				...chunk,
				exit_code: "code" in entry.finish ? entry.finish.code : -1,
				wall_time_seconds: (Date.now() - entry.startedAt) / 1000,
			};
			if (entry.completion.original_token_count !== undefined) {
				entry.completion.truncated = true;
				// Polls drain with the caller's budget, so name one large enough for the whole retained buffer.
				const tokens = Math.min(CAPACITY / 4, entry.completion.original_token_count);
				entry.completion.more = `write_stdin({ session_id: ${entry.id}, max_output_tokens: ${tokens} }) returns the full unread output`;
			}
		}
		this.completed.add(entry);
		// A tool turn can last longer than the manual polling window. Keep pending notices
		// until the next boundary (still subject to the per-session count limit).
		if (!entry.completion) this.scheduleExpiry(entry);
		if (entry.completion) this.publish(entry, entry.completion.output);
	}

	private remove(entry: Entry) {
		clearTimeout(entry.expiry);
		this.completed.delete(entry);
		this.records.delete(entry.id);
	}

	stopAll(): void {
		const entries = [...this.records.values()];
		for (const entry of entries) {
			this.remember(entry.id, "stopped_all");
			this.remove(entry);
			entry.terminal?.flush(true);
			if (!entry.finish && entry.background && entry.command)
				this.publish(entry, entry.output.drain(entry.command.max_output_tokens ?? 10_000, true).output, true);
			entry.wake?.(new Error("Exec session stopped"));
		}
		for (const entry of entries) entry.cancel(143);
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.stopAll();
		if (!this.hasActive) return;
		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<void>((resolve) => {
			timer = setTimeout(() => {
				log.warn("Exec session cleanup timed out during disposal", { pending: this.active.size });
				resolve();
			}, CLEANUP_WAIT);
		});
		try {
			await Promise.race([Promise.all(this.active), timeout]);
		} finally {
			clearTimeout(timer);
		}
	}
}
