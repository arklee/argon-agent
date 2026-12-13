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

async function tracked(cmd = command(), id = "exec/1", max_output_tokens?: number) {
	const start = manager.start(cmd.run, { yield_time_ms: 1 }, undefined, {
		toolCallId: id,
		cmd: "watch",
		max_output_tokens,
	});
	await Promise.resolve();
	cmd.send(Buffer.from("initial"));
	await vi.advanceTimersByTimeAsync(250);
	return { session_id: (await start).session_id! };
}

it("batches detached exits, publishing accumulated text but only notifying with unread tails", async () => {
	const publish = vi.fn();
	manager = new ExecSessionManager(vi.fn(), publish);
	const first = command();
	const second = command();
	const id = await tracked(first);
	expect(publish).toHaveBeenCalledWith(
		"exec/1",
		expect.objectContaining({ status: "running", id: id.session_id }),
		"watch",
	);
	await tracked(second, "exec/2");
	first.send(Buffer.from("more"));
	const poll = manager.poll({ ...id, yield_time_ms: 5 });
	await vi.advanceTimersByTimeAsync(5000);
	expect((await poll).output).toBe("more");
	first.send(Buffer.from("tail"));
	first.finish(2);
	second.finish();
	await vi.advanceTimersByTimeAsync(0);
	expect(publish).toHaveBeenCalledWith(
		"exec/1",
		expect.objectContaining({ status: "failed", output: "initialmoretail", exitCode: 2 }),
		"watch",
	);
	expect(manager.takeCompletions()).toMatchObject([
		{ ...id, command: "watch", output: "tail", exit_code: 2 },
		{ exit_code: 0 },
	]);
	expect(manager.takeCompletions()).toEqual([]);
	expect(() => manager.stop(id.session_id)).not.toThrow();
	await expect(manager.poll(id)).rejects.toThrow(
		`Process ${id.session_id} already exited; its result was delivered in a background shell completion`,
	);
});

async function notifiedTail() {
	const cmd = command();
	const id = await tracked(cmd, "exec/1", 1);
	cmd.send(Buffer.from("before-tail"));
	cmd.finish(2);
	await vi.advanceTimersByTimeAsync(0);
	expect(manager.takeCompletions()).toMatchObject([
		{
			...id,
			truncated: true,
			original_token_count: 3,
			output: "[output truncated; showing tail]\ntail",
			more: `write_stdin({ session_id: ${id.session_id}, max_output_tokens: 3 }) returns the full unread output`,
		},
	]);
	return id;
}

it("keeps truncated notices readable once without repeating the preview or briefing", async () => {
	const publish = vi.fn();
	manager = new ExecSessionManager(vi.fn(), publish);
	const id = await notifiedTail();
	expect(manager.hasCompletions).toBe(false);
	expect(manager.takeBriefing()).toBeUndefined();
	expect(manager.takeCompletions()).toEqual([]);
	await vi.advanceTimersByTimeAsync(30_000);
	await expect(manager.poll({ ...id, max_output_tokens: 3 })).resolves.toMatchObject({
		output: "before-tail",
		wall_time_seconds: 0.25,
		exit_code: 2,
	});
	expect(publish).toHaveBeenCalledTimes(2);
	await expect(manager.poll(id)).rejects.toThrow(/delivered/);
});

it("keeps a split UTF-8 character through the notice and applies the polling budget", async () => {
	manager = new ExecSessionManager(vi.fn(), vi.fn());
	const cmd = command();
	const id = await tracked(cmd, "exec/1", 1);
	const bytes = Buffer.from("🙂tail");
	cmd.send(bytes.subarray(0, 2));
	const poll = manager.poll(id);
	await vi.advanceTimersByTimeAsync(10_000);
	expect((await poll).output).toBe("");
	cmd.send(bytes.subarray(2));
	cmd.finish();
	await vi.advanceTimersByTimeAsync(0);
	expect(manager.takeCompletions()).toMatchObject([{ truncated: true }]);
	await expect(manager.poll({ ...id, max_output_tokens: 2 })).resolves.toMatchObject({
		output: "🙂tail",
		exit_code: 0,
	});
});

it("expires notified tails after ten minutes", async () => {
	manager = new ExecSessionManager(vi.fn(), vi.fn());
	const id = await notifiedTail();
	await vi.advanceTimersByTimeAsync(600_000);
	await expect(manager.poll(id)).rejects.toThrow(/expired/);
});

it("evicts an older notified tail before newer pending notices", async () => {
	manager = new ExecSessionManager(vi.fn(), vi.fn());
	const id = await notifiedTail();
	for (let i = 0; i < 64; i++) {
		const cmd = command();
		await tracked(cmd);
		cmd.finish();
		await vi.advanceTimersByTimeAsync(0);
	}
	await expect(manager.poll(id)).rejects.toThrow(/expired/);
	expect(manager.takeCompletions()).toHaveLength(64);
});

it.each([true, false])("does not wake on a claimed exit (poll first: %s)", async (pollFirst) => {
	manager = new ExecSessionManager(vi.fn(), vi.fn());
	const cmd = command();
	const id = await tracked(cmd);
	const poll = pollFirst ? manager.poll(id) : undefined;
	cmd.finish();
	await vi.advanceTimersByTimeAsync(0);
	expect(manager.hasCompletions).toBe(!pollFirst);
	expect(await (poll ?? manager.poll(id))).toMatchObject({ exit_code: 0 });
	expect(manager.takeCompletions()).toEqual([]);
});

it("stops only the selected process without waking the model and remembers why each process stopped", async () => {
	const publish = vi.fn();
	manager = new ExecSessionManager(vi.fn(), publish);
	const cmd = command();
	const other = command();
	const id = await tracked(cmd);
	const otherId = await tracked(other, "exec/2");
	manager.stop(id.session_id);
	await vi.advanceTimersByTimeAsync(0);
	expect(cmd.signal.aborted).toBe(true);
	expect(other.signal.aborted).toBe(false);
	expect(() => manager.stop(id.session_id)).not.toThrow();
	await expect(manager.poll(id)).rejects.toThrow(`Process ${id.session_id} was stopped by the user`);
	expect(() => manager.stop(-1)).toThrow("Unknown process -1");
	expect(publish).toHaveBeenLastCalledWith("exec/1", expect.objectContaining({ status: "stopped" }), "watch");
	expect(manager.hasCompletions).toBe(false);
	other.finish();
	await vi.advanceTimersByTimeAsync(0);
	expect(manager.hasCompletions).toBe(true);
	manager.stop(otherId.session_id);
	expect(manager.hasCompletions).toBe(true);
	manager.stopAll();
	expect(() => manager.stop(otherId.session_id)).not.toThrow();
	await expect(manager.poll(otherId)).rejects.toThrow(
		`Process ${otherId.session_id} was stopped when shell tools were turned off`,
	);
	expect(manager.takeCompletions()).toEqual([]);
});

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
	await expect(manager.poll(input)).rejects.toThrow(/turned off/);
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

it("runs active commands without a lifetime deadline and expires manual tails", async () => {
	const cmd = command();
	const input = await background(cmd);
	for (let i = 1; i < 64; i++) await background();
	await vi.advanceTimersByTimeAsync(3600_000);
	expect(cmd.signal.aborted).toBe(false);
	cmd.finish();
	expect(await manager.poll(input)).toMatchObject({ exit_code: 0 });
	const tail = command();
	const id = await background(tail);
	tail.finish();
	await vi.advanceTimersByTimeAsync(600_001);
	await expect(manager.poll(id)).rejects.toThrow(/expired/);
});

it("evicts oldest completed records without disturbing live commands", async () => {
	const live = await background();
	const ids = [];
	for (let i = 0; i < 64; i++) {
		const cmd = command();
		ids.push(await background(cmd));
		cmd.finish();
	}
	await vi.advanceTimersByTimeAsync(0);
	await expect(manager.poll(ids[0]!)).rejects.toThrow(/expired/);
	expect(await manager.poll(ids[1]!)).toMatchObject({ exit_code: 0 });
	expect(await manager.poll({ ...live, terminate: true })).toMatchObject({ exit_code: 143 });
});

it("warns when pruning a pending result but not a manual tail", async () => {
	const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
	manager = new ExecSessionManager(vi.fn(), vi.fn());
	try {
		const ids = [];
		for (let i = 0; i < 66; i++) {
			const cmd = command();
			ids.push(i === 0 ? await background(cmd) : await tracked(cmd));
			cmd.finish();
			await vi.advanceTimersByTimeAsync(0);
			if (i === 64) {
				await expect(manager.poll(ids[0]!)).rejects.toThrow(/expired/);
				expect(warn).not.toHaveBeenCalled();
			}
		}
		expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("pending"), { id: ids[1]!.session_id });
		expect(manager.takeCompletions().map((r) => r.session_id)).toEqual(ids.slice(2).map((r) => r.session_id));
	} finally {
		warn.mockRestore();
	}
});

it("retains only the last 256 tombstones", async () => {
	const ids = [];
	for (let i = 0; i < 257; i++) {
		ids.push(await background());
		manager.stopAll();
	}
	await expect(manager.poll(ids[0]!)).rejects.toThrow(/Unknown/);
	await expect(manager.poll(ids[1]!)).rejects.toThrow(/turned off/);
});

it("writes to a tty, normalizes preview and output, and clamps write and poll waits", async () => {
	const write = vi.fn();
	const publish = vi.fn();
	manager = new ExecSessionManager(vi.fn(), publish);
	const cmd = command();
	const start = manager.start(
		(signal, emit, setInput) => {
			setInput(write);
			return cmd.run(signal, emit);
		},
		{ yield_time_ms: 1 },
		undefined,
		{ toolCallId: "pty", cmd: "read" },
		{ tty: true, mode: "read-only", escalated: false },
	);
	await Promise.resolve();
	cmd.send(Buffer.from("\x1b[31mold\rprompt> "));
	await vi.advanceTimersByTimeAsync(250);
	const first = await start;
	expect(first.output).toBe("prompt> ");
	expect(publish.mock.calls[0]?.[1].output).toBe(first.output);
	for (const [chars, yield_time_ms, ms] of [
		["hi\n", undefined, 250],
		["\x03", 1, 250],
		["x", 999999, 30000],
		["", 999999, 300000],
	] as const) {
		const pending = manager.poll({ session_id: first.session_id!, chars, yield_time_ms });
		if (chars) expect(write).toHaveBeenLastCalledWith(chars);
		await vi.advanceTimersByTimeAsync(ms);
		expect((await pending).wall_time_seconds).toBe(ms / 1000);
	}
	expect(write).toHaveBeenCalledTimes(3);
});

it("protects eight recent entries including a polled process, then stops the LRU live command", async () => {
	const publish = vi.fn();
	manager = new ExecSessionManager(vi.fn(), publish);
	const recent = command();
	const id = await tracked(recent);
	const oldest = command();
	const victim = await tracked(oldest, "victim");
	for (let i = 0; i < 55; i++) await background();
	const poll = manager.poll({ ...id, yield_time_ms: 1 });
	await vi.advanceTimersByTimeAsync(5000);
	await poll;
	recent.finish();
	for (let i = 0; i < 7; i++) await background();
	await background();
	expect(oldest.signal.aborted).toBe(true);
	expect(publish).toHaveBeenCalledWith("victim", expect.objectContaining({ status: "stopped" }), "watch");
	await expect(manager.poll(victim)).rejects.toThrow(
		`Process ${victim.session_id} was stopped to make room for new commands`,
	);
	expect(await manager.poll(id)).toMatchObject({ exit_code: 0 });
});
