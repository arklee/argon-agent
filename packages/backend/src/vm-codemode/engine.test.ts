import { afterEach, describe, expect, it } from "vitest";
import { VmEngine } from "./engine.ts";

describe("VmEngine", () => {
	const engines: VmEngine[] = [];
	const createEngine = () => {
		const e = new VmEngine();
		engines.push(e);
		return e;
	};

	afterEach(async () => {
		await Promise.all(engines.splice(0).map((e) => e.dispose()));
	});

	describe("output budget", () => {
		const options = {
			stateMode: "stateless" as const,
			stripTypes: false,
			allowTopLevelReturn: true,
			discardReturn: false,
			errorClass: "Error" as const,
			maxOutputChars: 8,
			tools: [],
			callTool: async () => ({ value: null }),
		};

		it.each([
			['text("hi"); return "123456"', "123456", false],
			['text("hi"); return "1234567"', "123456", true],
			['return { big: "a".repeat(100_000) }', '{\n  "big', true],
			['text("hi"); return "12345🙂"', "12345", true],
			['text("12345678"); return ""', undefined, true],
			['text("123456789"); return "x"', undefined, true],
		])("budgets the return from %s", async (code, value, outputTruncated) => {
			const result = await createEngine().run({ ...options, code });
			expect(result).toMatchObject({ status: "completed", value, outputTruncated });
		});

		it.each([
			["text", "text"],
			["console.log", "console"],
		])("keeps the prefix of an overflowing %s item and closes the segment", async (emit, type) => {
			const result = await createEngine().run({
				...options,
				code: `text("hi"); ${emit}("甲乙丙丁戊🙂" + "x".repeat(100_000)); text("z");`,
			});
			expect(result).toMatchObject({
				status: "completed",
				output: [
					{ type: "text", text: "hi" },
					{ type, text: "甲乙丙丁戊" },
				],
				outputTruncated: true,
			});
		});

		it("drops an overflowing image and any subsequent items", async () => {
			const result = await createEngine().run({
				...options,
				maxOutputChars: 513,
				code: `text("hi"); image("data:image/png;base64,YQ=="); text("later"); return "value";`,
			});
			expect(result).toMatchObject({
				status: "completed",
				output: [{ type: "text", text: "hi" }],
				value: undefined,
				outputTruncated: true,
			});
		});

		it("replays image-only results without printing their base64 through text()", async () => {
			const image = { type: "image" as const, data: "YQ==", mimeType: "image/png" };
			const result = await createEngine().run({
				...options,
				maxOutputChars: 1024,
				code: "const result = await tools.read({}); text(result); inspect(result); content(result);",
				tools: [{ name: "read", exposed: "read" }],
				callTool: async () => ({ value: image, inspectBlocks: [image] }),
			});
			expect(result).toMatchObject({
				status: "completed",
				output: [image, image],
				outputTruncated: false,
			});
		});

		it.each([
			[3, "abc", undefined, true],
			[6, "abcd", "ef", true],
			[8, "abcd", "efgh", false],
		] as const)("applies a %i-char wait budget to already settled output", async (limit, text, value, truncated) => {
			const engine = createEngine();
			const gate = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			engine.setTimersPaused(true);
			const running = engine.run({
				...options,
				stateMode: "scoped-repl",
				code: 'const ready = 1; text("old"); await tools.gate({}); text("abcd"); return "efgh";',
				maxOutputChars: 2,
				pendingOutputChars: 64,
				yieldTimeMs: 10,
				tools: [{ name: "gate", exposed: "gate" }],
				callTool: async () => {
					started.resolve();
					await gate.promise;
					return { value: null };
				},
			});
			await started.promise;
			engine.setTimersPaused(false);
			const first = await running;
			if (first.status !== "yielded") throw new Error("Expected yield");
			const again = await engine.wait(first.cellId, { yieldTimeMs: 10, maxOutputChars: 1 });
			expect(again).toMatchObject({ status: "yielded", output: [], outputTruncated: false });
			gate.resolve();
			await expect.poll(() => engine.bindings).toContain("ready");
			expect(await engine.wait(first.cellId, { maxOutputChars: limit })).toMatchObject({
				status: "completed",
				output: [{ type: "text", text }],
				value,
				outputTruncated: truncated,
			});
			expect(await engine.wait(first.cellId)).toMatchObject({ status: "failed", output: [] });
		});

		it("resets the budget and truncation flag after a yield", async () => {
			const engine = createEngine();
			engine.setTimersPaused(true);
			const gate = Promise.withResolvers<void>();
			const started = Promise.withResolvers<void>();
			const running = engine.run({
				...options,
				code: `text("123456789"); text("dropped"); await tools.gate({}); text("next"); return "done";`,
				yieldTimeMs: 10,
				tools: [{ name: "gate", exposed: "gate" }],
				callTool: async () => {
					started.resolve();
					await gate.promise;
					return { value: null };
				},
			});
			await started.promise;
			engine.setTimersPaused(false);
			const first = await running;
			expect(first).toMatchObject({
				status: "yielded",
				output: [{ type: "text", text: "12345678" }],
				outputTruncated: true,
			});
			if (first.status !== "yielded") throw new Error("Expected yield");
			const waiting = engine.wait(first.cellId);
			gate.resolve();
			expect(await waiting).toMatchObject({
				status: "completed",
				output: [{ type: "text", text: "next" }],
				value: "done",
				outputTruncated: false,
			});
		});
	});

	it.each([
		{
			label: "mixed result",
			value: { text: "A\nB", images: [{ type: "image", data: "YQ==", mimeType: "image/png" }] },
		},
		{ label: "object", value: { field: "original" } },
		{ label: "array", value: ["original"] },
	])("replays image blocks only for the unchanged $label from a tool call", async ({ value }) => {
		const engine = createEngine();
		const image = { type: "image" as const, data: "YQ==", mimeType: "image/png" };
		const blocks = [{ type: "text" as const, text: "A" }, image, { type: "text" as const, text: "B" }];
		const result = await engine.run({
			code: `
					const result = await tools.read({});
					inspect(result);
					content(result);
					text(result);
					inspect({ ...result });
					content({ ...result });
					result.changed = true;
					if (Array.isArray(result)) result.push("changed");
					inspect(result);
				`,
			stateMode: "stateless",
			stripTypes: false,
			allowTopLevelReturn: false,
			discardReturn: true,
			errorClass: "Error",
			tools: [{ name: "read", exposed: "read" }],
			callTool: async () => ({ value, inspectText: "A\nB", inspectBlocks: blocks }),
		});
		const emitted = [blocks[0], { ...image, detail: "high" }, blocks[2]];
		const modified = Array.isArray(value) ? [...value, "changed"] : { ...value, changed: true };
		expect(result).toMatchObject({
			status: "completed",
			output: [
				...emitted,
				...emitted,
				{ type: "text", text: "A\nB" },
				{ type: "text", text: JSON.stringify({ ...value }, null, 2) },
				{ type: "text", text: JSON.stringify({ ...value }, null, 2) },
				{ type: "text", text: JSON.stringify(modified, null, 2) },
			],
		});
	});

	it("exposes full tool metadata and guidelines in ALL_TOOLS", async () => {
		const engine = createEngine();
		const result = await engine.run({
			code: "text(JSON.stringify(ALL_TOOLS))",
			stateMode: "scoped-repl",
			stripTypes: false,
			allowTopLevelReturn: false,
			discardReturn: true,
			errorClass: "Error",
			tools: [
				{
					name: "read",
					exposed: "read",
					description: "Full description\nSecond line",
					guidelines: ["First", "Second"],
				},
				{ name: "other", exposed: "other", description: "Other" },
			],
			callTool: async () => ({ value: null }),
		});
		expect(result.status).toBe("completed");
		if (result.status === "completed")
			expect(result.output).toEqual([
				{
					type: "text",
					text: JSON.stringify([
						{ name: "read", description: "Full description\nSecond line", guidelines: ["First", "Second"] },
						{ name: "other", description: "Other", guidelines: [] },
					]),
				},
			]);
	});

	it("persists scoped-repl bindings, allows re-declaration, and resets cleanly", async () => {
		const engine = createEngine();
		const r1 = await engine.run({
			code: "const x: number = 10; let count = 1; function inc(n: number) { return n + x; }",
			stateMode: "scoped-repl",
			stripTypes: true,
			allowTopLevelReturn: false,
			discardReturn: true,
			errorClass: "ToolCallError",
			tools: [],
			callTool: async () => ({ value: null }),
		});
		expect(r1.status).toBe("completed");
		if (r1.status === "completed") {
			expect(r1.bindings.map((b) => b.name).sort()).toEqual(["count", "inc", "x"]);
		}

		// Re-declare const x, mutate count, and call previously defined inc
		const r2 = await engine.run({
			code: "const x = 100; count += inc(5); inspect(x, count);",
			stateMode: "scoped-repl",
			stripTypes: false,
			allowTopLevelReturn: false,
			discardReturn: true,
			errorClass: "ToolCallError",
			tools: [],
			callTool: async () => ({ value: null }),
		});
		expect(r2.status).toBe("completed");
		if (r2.status === "completed") {
			expect(r2.output).toEqual([{ type: "text", text: "100 16" }]);
		}

		await engine.reset();
		expect(engine.bindings).toEqual([]);
	});

	it("retains earlier declarations when a later statement throws", async () => {
		const engine = createEngine();
		const r1 = await engine.run({
			code: "const saved = 42; throw new Error('boom');",
			stateMode: "scoped-repl",
			stripTypes: false,
			allowTopLevelReturn: false,
			discardReturn: true,
			errorClass: "Error",
			tools: [],
			callTool: async () => ({ value: null }),
		});
		expect(r1.status).toBe("failed");
		if (r1.status === "failed") {
			expect(r1.stateReset).toBe(false);
		}

		const r2 = await engine.run({
			code: "inspect(saved);",
			stateMode: "scoped-repl",
			stripTypes: false,
			allowTopLevelReturn: false,
			discardReturn: true,
			errorClass: "Error",
			tools: [],
			callTool: async () => ({ value: null }),
		});
		expect(r2.status).toBe("completed");
		if (r2.status === "completed") {
			expect(r2.output).toEqual([{ type: "text", text: "42" }]);
		}
	});

	it("supports ToolCallError and direct-inspection text for unmodified tool results", async () => {
		const engine = createEngine();
		const r = await engine.run({
			code: `
				const res = await tools.read({ path: "a.txt" });
				inspect(res);
				inspect({ ...res });
				try {
					await tools.failTool({});
				} catch (e) {
					inspect(e instanceof ToolCallError, e.toolName, e.message);
				}
			`,
			stateMode: "scoped-repl",
			stripTypes: false,
			allowTopLevelReturn: false,
			discardReturn: true,
			errorClass: "ToolCallError",
			tools: [
				{ name: "read", exposed: "read", readOnly: true },
				{ name: "failTool", exposed: "failTool", readOnly: true },
			],
			callTool: async (name) => {
				if (name === "read") {
					return { value: { lines: ["hello"] }, inspectText: "1: hello" };
				}
				throw new Error("permission denied");
			},
		});
		expect(r.status).toBe("completed");
		if (r.status === "completed") {
			expect(r.output[0]).toEqual({ type: "text", text: "1: hello" });
			expect(r.output[1]).toEqual({ type: "text", text: JSON.stringify({ lines: ["hello"] }, null, 2) });
			expect(r.output[2]).toEqual({ type: "text", text: "true failTool permission denied" });
		}
	});

	it("supports yield and wait resume / terminate", async () => {
		const engine = createEngine();
		const r1 = await engine.run({
			code: `
				await tools.slow({});
				text("finished");
				return 123;
			`,
			stateMode: "scoped-repl",
			stripTypes: false,
			allowTopLevelReturn: true,
			discardReturn: false,
			errorClass: "Error",
			yieldTimeMs: 20,
			tools: [{ name: "slow", exposed: "slow" }],
			callTool: async () => {
				await new Promise((res) => setTimeout(res, 80));
				return { value: "ok" };
			},
		});
		expect(r1.status).toBe("yielded");
		if (r1.status === "yielded") {
			const r2 = await engine.wait(r1.cellId, { yieldTimeMs: 2000 });
			expect(r2.status).toBe("completed");
			if (r2.status === "completed") {
				expect(r2.value).toBe(123);
				expect(r2.output).toEqual([{ type: "text", text: "finished" }]);
			}
		}
	});

	it("terminates infinite loops on timeout and enforces tool call quota & write barrier", async () => {
		const engine = createEngine();
		const timeoutRes = await engine.run({
			code: "while (true) {}",
			stateMode: "scoped-repl",
			stripTypes: false,
			allowTopLevelReturn: false,
			discardReturn: true,
			errorClass: "ToolCallError",
			timeoutMs: 80,
			tools: [],
			callTool: async () => ({ value: null }),
		});
		expect(timeoutRes.status).toBe("failed");
		if (timeoutRes.status === "failed") {
			expect(timeoutRes.kind).toBe("timeout");
			expect(timeoutRes.stateReset).toBe(true);
		}

		const order: string[] = [];
		const quotaRes = await engine.run({
			code: `
				await Promise.all([tools.write({}), tools.read({}), tools.read({})]);
				await tools.read({});
			`,
			stateMode: "scoped-repl",
			stripTypes: false,
			allowTopLevelReturn: false,
			discardReturn: true,
			errorClass: "ToolCallError",
			maxToolCalls: 3,
			enforceWriteBarrier: true,
			tools: [
				{ name: "write", exposed: "write", readOnly: false },
				{ name: "read", exposed: "read", readOnly: true },
			],
			callTool: async (name) => {
				order.push(`start:${name}`);
				await new Promise((r) => setTimeout(r, 15));
				order.push(`end:${name}`);
				return { value: name };
			},
		});
		expect(quotaRes.status).toBe("failed");
		if (quotaRes.status === "failed") {
			expect(quotaRes.kind).toBe("quota");
		}
		// Write barrier: write must finish before reads start
		expect(order.slice(0, 2)).toEqual(["start:write", "end:write"]);
	});
});

describe("stateless worker isolation", () => {
	const engines: VmEngine[] = [];
	const createEngine = () => {
		const engine = new VmEngine();
		engines.push(engine);
		return engine;
	};
	const options = {
		stateMode: "stateless" as const,
		stripTypes: false,
		allowTopLevelReturn: true,
		discardReturn: false,
		errorClass: "Error" as const,
		tools: [],
		callTool: async () => ({ value: null }),
	};
	const seed = `
		const saved = 42;
		globalThis.leaked = 42;
		store("saved", { value: 42 });
		Object.prototype.objectLeak = 42;
		Array.prototype.arrayLeak = 42;
		Map.prototype.mapLeak = 42;
	`;
	const probe = `
		return [typeof saved, typeof globalThis.leaked, load("saved"),
			typeof ({}).objectLeak, typeof [].arrayLeak, typeof new Map().mapLeak];
	`;
	const clean = ["undefined", "undefined", { value: 42 }, "undefined", "undefined", "undefined"];

	afterEach(async () => {
		await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
	});

	it.each(["", "throw new Error('boom');", "while (true) {}"])(
		"retains only stored data across fresh workers after %s",
		async (ending) => {
			const engine = createEngine();
			const first = await engine.run({ ...options, code: seed + ending, timeoutMs: 500 });
			expect(first.status).toBe(ending ? "failed" : "completed");
			if (ending && first.status === "failed") {
				expect(first.kind).toBe(ending.startsWith("throw") ? "exception" : "timeout");
			}
			expect(engine.bindings).toEqual([]);
			const next = await engine.run({ ...options, code: probe });
			expect(next.status).toBe("completed");
			if (next.status === "completed") expect(next.value).toEqual(clean);
		},
	);

	it("enforces the total store cap across workers and propagates deletions", async () => {
		const engine = createEngine();
		const run = (code: string) => engine.run({ ...options, code });
		expect(await run('for (const k of "abcd") store(k, "x".repeat(262141))')).toMatchObject({ status: "completed" });
		expect(await run('store("e",1)')).toMatchObject({
			status: "failed",
			error: expect.stringContaining("Store is full"),
		});
		await run('store("a",undefined); store("e",1)');
		expect(await run('return [typeof load("a"), load("e")]')).toMatchObject({ value: ["undefined", 1] });
	});

	it("keeps the store through a scoped worker termination until explicit reset", async () => {
		const engine = createEngine();
		const run = (code: string) => engine.run({ ...options, stateMode: "scoped-repl", code });
		await run('store("x",42)');
		const blocked = run("await new Promise(()=>{})");
		engine.abortActive();
		expect(await blocked).toMatchObject({ stateReset: true });
		expect(await run('return load("x")')).toMatchObject({ value: 42 });
		await engine.reset();
		expect(await run('return typeof load("x")')).toMatchObject({ value: "undefined" });
	});

	it("delivers notifications once per yield outside the normal output budget", async () => {
		const engine = createEngine();
		const gate = Promise.withResolvers<void>();
		engine.setTimersPaused(true);
		const first = await engine.run({
			...options,
			enableNotify: true,
			yieldTimeMs: 10,
			maxOutputChars: 1,
			code: 'notify("first"); text("x"); await tools.gate(); notify("second"); text("y")',
			tools: [{ name: "gate", exposed: "gate" }],
			callTool: async () => {
				engine.setTimersPaused(false);
				await gate.promise;
				return { value: null };
			},
		});
		if (first.status !== "yielded") throw new Error("Expected yield");
		expect(first.output).toEqual([
			{ type: "text", text: "Notifications:\n- first" },
			{ type: "text", text: "x" },
		]);
		gate.resolve();
		expect(await engine.wait(first.cellId)).toMatchObject({
			status: "completed",
			outputTruncated: false,
			output: [{ text: "Notifications:\n- second" }, { text: "y" }],
		});
	});

	it("keeps the last 100 notifications with at most 16384 characters each", async () => {
		const engine = createEngine();
		const result = await engine.run({
			...options,
			enableNotify: true,
			maxOutputChars: 0,
			code: 'for(let i=0;i<100;i++) notify(i); notify("x".repeat(17000))',
		});
		expect(result.output).toEqual([
			{
				type: "text",
				text: ["Notifications:", ...Array.from({ length: 99 }, (_, i) => String(i + 1)), "x".repeat(16384)].join(
					"\n- ",
				),
			},
		]);
	});

	it("discards both realms when switching between scoped-repl and stateless", async () => {
		const engine = createEngine();
		expect((await engine.run({ ...options, stateMode: "scoped-repl", code: seed })).status).toBe("completed");
		expect(engine.bindings).toContain("saved");
		const once = await engine.run({ ...options, code: probe });
		expect(once.status).toBe("completed");
		if (once.status === "completed") expect(once.value).toEqual(clean);
		expect(engine.bindings).toEqual([]);
		expect((await engine.run({ ...options, code: seed })).status).toBe("completed");
		const repl = await engine.run({ ...options, stateMode: "scoped-repl", code: probe });
		expect(repl.status).toBe("completed");
		if (repl.status === "completed") expect(repl.value).toEqual(clean);
		// Returning to REPL still permits persistence and re-declaration, but not old state.
		await engine.run({ ...options, stateMode: "scoped-repl", code: "const saved = 7;" });
		const persisted = await engine.run({ ...options, stateMode: "scoped-repl", code: "return saved;" });
		expect(persisted.status).toBe("completed");
		if (persisted.status === "completed") expect(persisted.value).toBe(7);
	});

	it("keeps a yielded stateless cell alive across waits and rejected new runs", async () => {
		const engine = createEngine();
		let release!: () => void;
		let notifyStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			notifyStarted = resolve;
		});
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const running = engine.run({
			...options,
			code: `${seed}
				await tools.slow({});
				return [saved, globalThis.leaked, load("saved").value,
					({}).objectLeak, [].arrayLeak, new Map().mapLeak];
			`,
			yieldTimeMs: 10,
			tools: [{ name: "slow", exposed: "slow" }],
			callTool: async () => {
				notifyStarted();
				await blocked;
				return { value: null };
			},
		});
		const [first] = await Promise.all([running, started]);
		expect(first.status).toBe("yielded");
		if (first.status !== "yielded") return;
		for (const stateMode of ["scoped-repl", "stateless"] as const) {
			const rejected = await engine.run({ ...options, stateMode, code: "return 0;" });
			expect(rejected.status).toBe("failed");
			if (rejected.status === "failed") expect(rejected.error).toContain("still running");
		}
		const again = await engine.wait(first.cellId, { yieldTimeMs: 10 });
		expect(again.status).toBe("yielded");
		release();
		const final = await engine.wait(first.cellId);
		expect(final.status).toBe("completed");
		if (final.status === "completed") expect(final.value).toEqual(Array(6).fill(42));
		const next = await engine.run({ ...options, code: probe });
		expect(next.status).toBe("completed");
		if (next.status === "completed") expect(next.value).toEqual(clean);
	});
});

describe("scoped binding and reset regressions", () => {
	const options = {
		stateMode: "scoped-repl" as const,
		stripTypes: false,
		allowTopLevelReturn: true,
		discardReturn: true,
		errorClass: "Error" as const,
		tools: [],
		callTool: async () => ({ value: null }),
	};

	it.each([
		["let x = 1; x = 9;", "9"],
		["let x = 0; for (const n of [1, 2, 3]) x += n;", "6"],
		["let x = 1; x = 7; throw Error('boom');", "7"],
		["let { x } = { x: 1 }; x = 8; return;", "8"],
	])("persists the final value from %s", async (code, expected) => {
		const engine = new VmEngine();
		try {
			await engine.run({ ...options, code });
			const result = await engine.run({ ...options, code: "text(x)" });
			expect(result.output).toEqual([{ type: "text", text: expected }]);
		} finally {
			await engine.dispose();
		}
	});

	it("times out a reset when a completed cell leaves a microtask loop", async () => {
		const engine = new VmEngine(100);
		try {
			const result = await engine.run({ ...options, code: "(async () => { while (true) await null })();" });
			expect(result.status).toBe("completed");
			await engine.reset();
			const next = await engine.run({ ...options, code: "text('fresh')" });
			expect(next.output).toEqual([{ type: "text", text: "fresh" }]);
		} finally {
			await engine.dispose();
		}
	});

	it("resolves a pending reset when disposed", async () => {
		const engine = new VmEngine(5_000);
		await engine.run({ ...options, code: "(async () => { while (true) await null })();" });
		const reset = engine.reset();
		await engine.dispose();
		await reset;
	});

	it("pauses timeout and yield timers while interactions are pending and resumes afterward", async () => {
		const engine = new VmEngine();
		try {
			let releaseCall!: () => void;
			let notifyStarted!: () => void;
			const started = new Promise<void>((resolve) => {
				notifyStarted = resolve;
			});
			// Do not charge worker startup to the very short timers on a busy test runner.
			engine.setTimersPaused(true);
			const runPromise = engine.run({
				...options,
				code: "await tools.slow({});",
				timeoutMs: 90,
				yieldTimeMs: 45,
				tools: [{ name: "slow", exposed: "slow", readOnly: true }],
				callTool: async () => {
					engine.setTimersPaused(true);
					await new Promise<void>((resolve) => {
						releaseCall = resolve;
						notifyStarted();
					});
					engine.setTimersPaused(false);
					return { value: "ok" };
				},
			});

			await started;
			// Wait longer than both yieldTimeMs (45ms) and timeoutMs (90ms) while paused.
			await new Promise((r) => setTimeout(r, 140));
			let settled = false;
			void runPromise.then(() => {
				settled = true;
			});
			await new Promise((r) => setTimeout(r, 10));
			expect(settled).toBe(false);

			releaseCall();
			const outcome = await runPromise;
			expect(outcome.status).toBe("completed");
		} finally {
			await engine.dispose();
		}
	});

	it("aborts a yielded background cell via abortActive()", async () => {
		const engine = new VmEngine();
		try {
			let callAborted = false;
			let notifyCallStarted!: () => void;
			const callStarted = new Promise<void>((resolve) => {
				notifyCallStarted = resolve;
			});
			const runPromise = engine.run({
				...options,
				yieldTimeMs: 20,
				tools: [{ name: "waiter", exposed: "waiter", readOnly: true }],
				callTool: (_name: string, _args: unknown, signal: AbortSignal) =>
					new Promise((_resolve, reject) => {
						signal.addEventListener(
							"abort",
							() => {
								callAborted = true;
								reject(new Error("aborted"));
							},
							{ once: true },
						);
						notifyCallStarted();
					}),
				code: "await tools.waiter({});",
			});
			// Yield may precede worker startup on a busy runner. Wait for the tool's abort listener too.
			const [first] = await Promise.all([runPromise, callStarted]);
			expect(first.status).toBe("yielded");

			engine.abortActive("Session aborted");
			expect(callAborted).toBe(true);

			if (first.status === "yielded") {
				const after = await engine.wait(first.cellId);
				expect(after.status).toBe("failed");
			}
		} finally {
			await engine.dispose();
		}
	});

	it("pauses yield and timeout timers during nested tool calls when pauseTimersOnToolCalls is set", async () => {
		const engine = new VmEngine();
		try {
			const res = await engine.run({
				...options,
				code: `
					const out = await tools.slow({});
					text(out);
				`,
				// Both timers also run during worker startup, which can take tens of ms on a busy CI runner:
				// keep them well above that so only the paused tool call can exceed them.
				timeoutMs: 900,
				yieldTimeMs: 300,
				pauseTimersOnToolCalls: true,
				tools: [{ name: "slow", exposed: "slow", readOnly: true }],
				callTool: async () => {
					// Exceeds both yieldTimeMs and timeoutMs while the nested call is in flight.
					await new Promise((r) => setTimeout(r, 1_400));
					return { value: "finished" };
				},
			});
			expect(res.status).toBe("completed");
			if (res.status === "completed") {
				expect(res.output).toEqual([{ type: "text", text: "finished" }]);
			}

			// Pure-JS infinite loop still hits timeoutMs when no tool call is in flight.
			const loopRes = await engine.run({
				...options,
				code: "while (true) {}",
				timeoutMs: 80,
				pauseTimersOnToolCalls: true,
			});
			expect(loopRes.status).toBe("failed");
			if (loopRes.status === "failed") {
				expect(loopRes.kind).toBe("timeout");
			}
		} finally {
			await engine.dispose();
		}
	});

	it.each(["exit()", "throw new Error('boom')"])(
		"aborts orphaned in-flight nested tool calls when cell finishes via %s",
		async (ending) => {
			const engine = new VmEngine();
			try {
				let aborted = false;
				let notifyStarted!: () => void;
				const started = new Promise<void>((resolve) => {
					notifyStarted = resolve;
				});
				const res = await engine.run({
					...options,
					code: `
						void tools.orphan({});
						await tools.ready({});
						${ending};
					`,
					tools: [
						{ name: "orphan", exposed: "orphan", readOnly: true },
						{ name: "ready", exposed: "ready", readOnly: true },
					],
					callTool: (name: string, _args: unknown, signal: AbortSignal) => {
						if (name === "ready") return Promise.resolve({ value: "ok" });
						return new Promise((_resolve, reject) => {
							signal.addEventListener(
								"abort",
								() => {
									aborted = true;
									reject(new Error("aborted"));
								},
								{ once: true },
							);
							notifyStarted();
						});
					},
				});
				await started;
				expect(res.status).toBe(ending === "exit()" ? "completed" : "failed");
				expect(aborted).toBe(true);
			} finally {
				await engine.dispose();
			}
		},
	);

	it("keeps worker and REPL bindings alive on unawaited rejected tool calls", async () => {
		const engine = new VmEngine();
		try {
			const r1 = await engine.run({
				...options,
				code: `
					const kept = 99;
					tools.fail({});
					const ok = await tools.ok({});
					text(ok);
				`,
				tools: [
					{ name: "fail", exposed: "fail", readOnly: true },
					{ name: "ok", exposed: "ok", readOnly: true },
				],
				callTool: async (name) => {
					if (name === "fail") throw new Error("async fail");
					await new Promise((r) => setTimeout(r, 20));
					return { value: "good" };
				},
			});
			expect(r1.status).toBe("completed");
			if (r1.status === "completed") {
				expect(r1.output).toContainEqual({ type: "text", text: "good" });
			}

			const r2 = await engine.run({
				...options,
				code: "text(kept);",
			});
			expect(r2.status).toBe("completed");
			if (r2.status === "completed") {
				expect(r2.output).toEqual([{ type: "text", text: "99" }]);
			}
		} finally {
			await engine.dispose();
		}
	});
});
