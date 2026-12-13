import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ExecSessionManager } from "./exec-session-manager.ts";

import { log } from "./log.ts";

let manager: ExecSessionManager;
let changes: boolean[];
beforeEach(() => {
	vi.useFakeTimers();
	changes = [];
	manager = new ExecSessionManager(() => changes.push(manager.hasActive));
});
afterEach(async () => {
	await manager.dispose();
	vi.useRealTimers();
});

function command(autoCleanup = true) {
	let signal!: AbortSignal;
	let emit!: (chunk: Buffer) => void;
	let finish!: (code: number) => void;
	const run = (s: AbortSignal, send: typeof emit) =>
		new Promise<{ exitCode: number }>((resolve) => {
			signal = s;
			emit = send;
			finish = (exitCode) => resolve({ exitCode });
			if (autoCleanup) s.addEventListener("abort", () => finish(0));
		});
	return {
		run,
		get signal() {
			return signal;
		},
		send: (data: Buffer) => emit(data),
		finish: (code = 0) => finish(code),
	};
}

async function background(cmd = command()) {
	const result = manager.start(cmd.run, { yield_time_ms: 1 });
	await vi.advanceTimersByTimeAsync(250);
	const { session_id } = await result;
	if (!session_id) throw new Error("missing session");
	return { session_id };
}

it("returns nonzero exits but rejects launch failures", async () => {
	const result = await manager.start(async (_, send) => {
		send(Buffer.from("test"));
		return { exitCode: 1 };
	}, {});
	expect(result).toEqual({ exit_code: 1, output: "test", wall_time_seconds: expect.any(Number) });
	await expect(
		manager.start(() => {
			throw new Error("launch");
		}, {}),
	).rejects.toThrow("launch");
	expect(changes).toEqual([true, false, true, false]);
});

it("detaches the first signal, preserves UTF8 across yields and consumes the final tail once", async () => {
	const cmd = command();
	const cell = new AbortController();
	const start = manager.start(cmd.run, {}, cell.signal);
	await Promise.resolve();
	const data = Buffer.from("a中b");
	cmd.send(data.subarray(0, 2));
	await vi.advanceTimersByTimeAsync(10_000);
	const first = await start;
	expect(first.output).toBe("a");
	cell.abort();
	expect(cmd.signal.aborted).toBe(false);
	const input = { session_id: first.session_id ?? 0 };
	expect(Number.isSafeInteger(input.session_id)).toBe(true);
	await vi.advanceTimersByTimeAsync(310_000);
	await expect(manager.poll({ ...input, chars: "x" })).rejects.toThrow(/stdin/);
	cmd.send(data.subarray(2));
	const next = manager.poll({ ...input, chars: "", yield_time_ms: 1 });
	await vi.advanceTimersByTimeAsync(5000);
	expect(await next).toMatchObject({ ...input, output: "中b", wall_time_seconds: 5 });
	cmd.send(Buffer.from("end"));
	cmd.finish(2);
	await vi.advanceTimersByTimeAsync(0);
	expect(changes).toEqual([true, false]);
	expect(await manager.poll(input)).toMatchObject({ output: "end", exit_code: 2 });
	await expect(manager.poll(input)).rejects.toThrow(/Unknown/);
});

it("cancels only the poll, supports termination even during another poll", async () => {
	const cmd = command();
	const input = await background(cmd);
	cmd.send(Buffer.from("tail"));
	const controller = new AbortController();
	const poll = manager.poll(input, controller.signal);
	controller.abort();
	await expect(poll).rejects.toThrow(/aborted/);
	expect(cmd.signal.aborted).toBe(false);
	const second = manager.poll(input);
	await expect(manager.poll(input)).rejects.toThrow(/already/);
	const stop = manager.poll({ ...input, terminate: true });
	await expect(second).rejects.toThrow(/interrupted/);
	expect(cmd.signal.aborted).toBe(true);
	expect(await stop).toMatchObject({ output: "tail", exit_code: 143 });
});

it("aborts before delivery and tracks pending cleanup even after stopAll", async () => {
	const cmd = command(false);
	const controller = new AbortController();
	const start = manager.start(cmd.run, {}, controller.signal);
	await Promise.resolve();
	controller.abort();
	await expect(start).rejects.toThrow(/aborted/);
	expect(cmd.signal.aborted).toBe(true);
	const other = command();
	const input = await background(other);
	const poll = manager.poll(input);
	manager.stopAll();
	expect(other.signal.aborted).toBe(true);
	await expect(poll).rejects.toThrow(/stopped/);
	await expect(manager.poll(input)).rejects.toThrow(/Unknown/);
	const done = vi.fn();
	const disposal = manager.dispose().then(done);
	await vi.advanceTimersByTimeAsync(0);
	expect(done).not.toHaveBeenCalled();
	expect(manager.hasActive).toBe(true);
	cmd.finish();
	await disposal;
	expect(changes).toEqual([true, false]);
	await expect(manager.start(other.run, {})).rejects.toThrow(/disposed/);
});

it("reports pending termination without consuming output or forgetting active work", async () => {
	const cmd = command(false);
	const input = await background(cmd);
	cmd.send(Buffer.from("before"));
	const stop = manager.poll({ ...input, terminate: true, yield_time_ms: 30_000 });
	const failure = expect(stop).rejects.toThrow(/still terminating.*timed out/);
	await vi.advanceTimersByTimeAsync(2000);
	await failure;
	expect(manager.hasActive).toBe(true);
	expect(vi.getTimerCount()).toBe(0);
	const retry = expect(manager.poll(input)).rejects.toThrow(/still terminating/);
	await vi.advanceTimersByTimeAsync(2000);
	await retry;
	cmd.send(Buffer.from("after"));
	const final = manager.poll(input);
	cmd.finish();
	expect(await final).toMatchObject({ output: "beforeafter", exit_code: 143 });
	expect(changes).toEqual([true, false]);
	expect(vi.getTimerCount()).toBe(0);
});

it("bounds disposal but tracks a stuck runner until it actually settles", async () => {
	const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
	const cmd = command(false);
	try {
		const input = await background(cmd);
		const pending = expect(manager.poll(input)).rejects.toThrow(/stopped/);
		const disposal = manager.dispose();
		await pending;
		expect(cmd.signal.aborted).toBe(true);
		await vi.advanceTimersByTimeAsync(2000);
		await disposal;
		expect(warn).toHaveBeenCalledWith(expect.stringMatching(/cleanup timed out/), { pending: 1 });
		expect(vi.getTimerCount()).toBe(0);
		expect(changes).toEqual([true]);
	} finally {
		warn.mockRestore();
		cmd.finish();
	}
	await vi.advanceTimersByTimeAsync(0);
	expect(changes).toEqual([true, false]);
	expect(vi.getTimerCount()).toBe(0);
});

it("does not launch after synchronous stop or pre-abort", async () => {
	const run = vi.fn(command().run);
	await expect(manager.start(run, {}, AbortSignal.abort())).rejects.toThrow();
	const start = manager.start(run, {});
	manager.stopAll();
	await expect(start).rejects.toThrow(/stopped/);
	expect(run).not.toHaveBeenCalled();
	await background();
});

it("bounds memory and truncates to a UTF8-aligned tail", async () => {
	const result = await manager.start(
		async (_, send) => {
			send(Buffer.alloc(2 ** 21 + 3, 97));
			send(Buffer.from("中中文"));
			return { exitCode: 0 };
		},
		{ max_output_tokens: 2 },
	);
	expect(result.output).toMatch(/truncated.*\n中文$/);
	expect(result.original_token_count).toBe((2 ** 21 + 12) / 4);
});

it("limits active commands, cancels on deadline and expires tails", async () => {
	const cmd = command();
	const input = await background(cmd);
	for (let i = 1; i < 16; i++) await background();
	await expect(manager.start(command().run, {})).rejects.toThrow(/limit/);
	await vi.advanceTimersByTimeAsync(3600_000);
	expect(cmd.signal.aborted).toBe(true);
	expect(await manager.poll(input)).toMatchObject({ exit_code: 124 });
	const tail = command();
	const id = await background(tail);
	tail.finish();
	await vi.advanceTimersByTimeAsync(600_001);
	await expect(manager.poll(id)).rejects.toThrow(/expired/);
});

it("evicts oldest completed records without disturbing live commands", async () => {
	const live = await background();
	const ids = [];
	for (let i = 0; i < 33; i++) {
		const cmd = command();
		ids.push(await background(cmd));
		cmd.finish();
	}
	await vi.advanceTimersByTimeAsync(0);
	await expect(manager.poll(ids[0]!)).rejects.toThrow(/expired/);
	expect(await manager.poll(ids[1]!)).toMatchObject({ exit_code: 0 });
	expect(await manager.poll({ ...live, terminate: true })).toMatchObject({ exit_code: 143 });
});
