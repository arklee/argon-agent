import { randomInt } from "node:crypto";
import { StringDecoder } from "node:string_decoder";

import { log } from "./log.ts";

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

type Run = (signal: AbortSignal, onData: (chunk: Buffer) => void) => Promise<{ exitCode: number | null }>;
const CLEANUP_WAIT = 2000;
const MAX_ACTIVE = 16;
const MAX_COMPLETED = 32;
const LIFETIME = 60 * 60_000;
const RETENTION = 10 * 60_000;
const CAPACITY = 1024 * 1024;

// A byte ring bounds both memory and append cost even for many tiny writes.
class Output {
	private readonly ring = Buffer.allocUnsafe(CAPACITY);
	private readonly decoder = new StringDecoder("utf8");
	private bytes = 0;

	append(chunk: Buffer) {
		this.bytes += chunk.length;
		if (chunk.length > CAPACITY) chunk = chunk.subarray(-CAPACITY);
		const start = (this.bytes - chunk.length) % CAPACITY;
		const written = chunk.copy(this.ring, start);
		if (written < chunk.length) chunk.copy(this.ring, 0, written);
	}

	drain(tokens: number, done: boolean): Pick<ExecResult, "output" | "original_token_count"> {
		const bytes = this.bytes;
		this.bytes = 0;
		const offset = bytes % CAPACITY;
		const overflow = bytes > CAPACITY;
		let data: Buffer = overflow
			? Buffer.concat([this.ring.subarray(offset), this.ring.subarray(0, offset)])
			: this.ring.subarray(0, bytes);
		if (overflow) {
			this.decoder.end(); // any pending prefix belongs to the discarded data
			data = utf8Tail(data, 0);
		}
		const output = done ? this.decoder.end(data) : this.decoder.write(data);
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

class Entry {
	readonly controller = new AbortController();
	readonly output = new Output();
	readonly id = randomInt(1, 2 ** 47);
	finish?: { code: number } | { error: unknown };
	cancelCode?: number;
	wake?: (error?: Error) => void;
	expiry?: NodeJS.Timeout;
	deadline?: NodeJS.Timeout;

	cancel(code: number) {
		if (this.finish || this.controller.signal.aborted) return;
		clearTimeout(this.deadline);
		this.cancelCode = code;
		this.controller.abort();
	}
}

/** One owner per session. Run must settle only after its process tree and sandbox have been cleaned up. */
export class ExecSessionManager {
	private readonly records = new Map<number, Entry>();
	private readonly completed = new Set<Entry>();
	private readonly active = new Set<Promise<void>>();
	private disposed = false;

	constructor(private readonly onActivityChanged: () => void) {}

	get hasActive() {
		return this.active.size !== 0;
	}

	async start(run: Run, options: Options, signal?: AbortSignal): Promise<ExecResult> {
		signal?.throwIfAborted();
		if (this.disposed) throw new Error("Exec session manager disposed");
		if (this.active.size >= MAX_ACTIVE) throw new Error(`Too many active commands (limit ${MAX_ACTIVE})`);
		let entry = new Entry();
		while (this.records.has(entry.id)) entry = new Entry();
		this.records.set(entry.id, entry);
		// Register cleanup before entering injected code (including synchronous failures or stopAll).
		const task = Promise.resolve().then(async () => {
			entry.deadline = setTimeout(() => entry.cancel(124), LIFETIME).unref();
			try {
				entry.controller.signal.throwIfAborted();
				const result = await run(entry.controller.signal, (chunk) => {
					if (!entry.finish) entry.output.append(chunk);
				});
				entry.finish = { code: entry.cancelCode ?? result.exitCode ?? -1 };
			} catch (error) {
				entry.finish = entry.cancelCode === undefined ? { error } : { code: entry.cancelCode };
			} finally {
				clearTimeout(entry.deadline);
				this.active.delete(task);
				if (this.records.get(entry.id) === entry) {
					if (entry.wake) entry.wake();
					else this.retain(entry);
				}
				if (!this.hasActive) this.onActivityChanged();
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
		if (!entry) throw new Error(`Unknown or expired exec session ${input.session_id}`);
		if (input.chars !== undefined && input.chars !== "") throw new Error("Pipe commands do not support stdin");
		if (entry.wake) {
			if (!input.terminate) throw new Error("Exec session already being polled");
			entry.wake(new Error("Poll interrupted by termination"));
		}
		const result = this.wait(entry, input, false, signal);
		if (input.terminate) entry.cancel(143);
		return result;
	}

	private wait(entry: Entry, options: Options, initial: boolean, signal?: AbortSignal): Promise<ExecResult> {
		const started = performance.now();
		const delay = Math.min(30_000, Math.max(initial ? 250 : 5000, options.yield_time_ms ?? 10_000));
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
					if ("error" in entry.finish) return reject(entry.finish.error);
				}
				resolve({
					...entry.output.drain(options.max_output_tokens ?? 10_000, !!entry.finish),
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

	private retain(entry: Entry) {
		this.completed.add(entry);
		entry.expiry = setTimeout(() => this.remove(entry), RETENTION).unref();
		if (this.completed.size > MAX_COMPLETED) {
			const oldest = this.completed.values().next().value;
			if (oldest) this.remove(oldest);
		}
	}

	private remove(entry: Entry) {
		clearTimeout(entry.expiry);
		this.completed.delete(entry);
		this.records.delete(entry.id);
	}

	stopAll(): void {
		const entries = [...this.records.values()];
		for (const entry of entries) {
			this.remove(entry);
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
