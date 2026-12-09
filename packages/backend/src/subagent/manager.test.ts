import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { BUILTIN_AGENTS } from "./agents.ts";
import { foldSubagentEntries, SubagentManager } from "./manager.ts";
import type { ChildSessionHandle, RunSubagentDeps, SpawnChildSessionOptions } from "./runner.ts";

const dirs: string[] = [];
afterEach(async () => {
	vi.useRealTimers();
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function fixture() {
	const dir = await mkdtemp(join(tmpdir(), "argon-manager-"));
	dirs.push(dir);
	const children: Array<{
		options: SpawnChildSessionOptions;
		handle: ChildSessionHandle;
		finish: (result?: { turnLimitReached?: boolean }) => void;
		activity: (value: { turns?: number; toolUses?: number; activity?: string }) => void;
		tokens: (value: number) => void;
	}> = [];
	let nextChild = 0;
	const deps: RunSubagentDeps = {
		agentDir: dir,
		argonHome: dir,
		modelRuntime: {} as ModelRuntime,
		getSubagentSettings: () => ({ maxConcurrent: 1 }),
		getParentPermissionMode: () => "workspace-write",
		releaseChildSession: vi.fn(),
		spawnChildSession: async (options) => {
			const childIndex = nextChild++;
			const path = join(options.sessionDir, `${childIndex}.jsonl`);
			await mkdir(options.sessionDir, { recursive: true });
			await writeFile(
				path,
				options.fork ? JSON.stringify({ type: "custom", customType: "argon.subagent_fork", data: options.fork }) : "{}",
			);
			let finish!: (result?: { turnLimitReached?: boolean }) => void;
			let activity!: (value: { turns?: number; toolUses?: number; activity?: string }) => void;
			let tokens!: (value: number) => void;
			const handle: ChildSessionHandle = {
				sessionId: `child-${childIndex}`,
				sessionPath: path,
				modelLabel: undefined,
				thinkingLevel: "off",
				setSessionName: vi.fn(),
				steer: vi.fn(async () => {}),
				abort: vi.fn(async () => finish()),
				runPrompt: vi.fn(
					(
						_text: string,
						opts: Parameters<ChildSessionHandle["runPrompt"]>[1],
					): ReturnType<ChildSessionHandle["runPrompt"]> =>
						new Promise((resolve) => {
							activity = (value) => opts.onActivity?.(value);
							tokens = (value) => opts.onTokens?.(value);
							finish = (result) => resolve({ content: "report", tokens: 5, branch: [], ...result });
						}),
				),
			};
			children.push({
				options,
				handle,
				finish: (result) => finish(result),
				activity: (value) => activity(value),
				tokens: (value) => tokens(value),
			});
			return handle;
		},
	};
	const emitted = vi.fn();
	const persisted = vi.fn();
	const notices = vi.fn();
	const manager = new SubagentManager(
		deps,
		{ isRunning: () => true, lastRunOutcome: () => undefined, sendNotice: notices },
		emitted,
		(record, result) => persisted(structuredClone(record), result ? structuredClone(result) : undefined),
		async (record) => ({
			parentSessionId: "parent",
			parentBranch: [],
			agent: BUILTIN_AGENTS[0]!,
			task: record.prompt,
			cwd: dir,
			projectTrusted: false,
			description: record.description,
		}),
	);
	const start = (task: string, background = true) =>
		manager.start({
			parentSessionId: "parent",
			parentBranch: [],
			agent: BUILTIN_AGENTS[0]!,
			task,
			cwd: dir,
			projectTrusted: false,
			description: task,
			background,
		});
	return { manager, start, children, emitted, persisted, notices, deps, dir };
}
it("enforces FIFO slots and lets foreground work bypass the pool", async () => {
	const f = await fixture();
	const a = f.start("a");
	const b = f.start("b");
	const c = f.start("c");
	const d = f.start("d", false);
	await vi.waitFor(() => expect(f.children).toHaveLength(2));
	expect(f.children.map((x) => x.options.task).sort()).toEqual(["a", "d"]);
	expect(f.manager.resolve(b.record.id)?.status).toBe("queued");
	f.children.find((child) => child.options.task === "a")!.finish();
	await a.settled;
	await vi.waitFor(() => expect(f.children).toHaveLength(3));
	expect(f.children[2]!.options.task).toBe("b");
	f.children[2]!.finish();
	await b.settled;
	await vi.waitFor(() => expect(f.children).toHaveLength(4));
	expect(f.children[3]!.options.task).toBe("c");
	f.children[3]!.finish();
	f.children.find((child) => child.options.task === "d")!.finish();
	await Promise.all([c.settled, d.settled]);
	f.manager.dispose();
});
it("steers running and queued agents and resumes a finished child", async () => {
	const f = await fixture();
	const a = f.start("a");
	const b = f.start("b");
	await vi.waitFor(() => expect(f.children).toHaveLength(1));
	expect(await f.manager.steer(a.record.handle, "hello")).toBe("steered");
	expect(await f.manager.steer(b.record.id, "later")).toBe("queued");
	expect(f.children[0]!.handle.steer).toHaveBeenCalledWith("hello");
	f.children[0]!.finish();
	await a.settled;
	await vi.waitFor(() => expect(f.children).toHaveLength(2));
	expect(f.children[1]!.handle.steer).toHaveBeenCalledWith("later");
	expect(await f.manager.steer(a.record.id, "again")).toBe("resumed");
	expect(f.manager.resolve(a.record.id)?.round).toBe(2);
	f.children[1]!.finish();
	await b.settled;
	await vi.waitFor(() => expect(f.children).toHaveLength(3));
	expect(f.children[2]!.options.resumeSessionPath).toBe(f.children[0]!.handle.sessionPath);
	f.children[2]!.finish();
	await f.manager.result(a.record.id, true);
	f.manager.dispose();
});
it("stops one or all including queued work", async () => {
	const f = await fixture();
	const a = f.start("a");
	const b = f.start("b");
	const c = f.start("c");
	await vi.waitFor(() => expect(f.children).toHaveLength(1));
	expect(f.manager.stop(b.record.id)).toBe(1);
	expect((await b.settled).status).toBe("aborted");
	expect(f.manager.stop()).toBe(2);
	await Promise.all([a.settled, c.settled]);
	expect(f.manager.resolve(c.record.id)?.status).toBe("stopped");
	f.manager.dispose();
});
it("backgrounding releases the foreground caller", async () => {
	const f = await fixture();
	const a = f.start("a", false);
	await vi.waitFor(() => expect(f.children).toHaveLength(1));
	expect(f.manager.background(a.record.id)).toBe(1);
	await a.backgrounded;
	f.children[0]!.finish();
	await a.settled;
	expect(f.manager.resolve(a.record.id)?.delivery).toBe("pending");
	f.manager.dispose();
});
it("throttles activity and records turn-limit completion", async () => {
	const f = await fixture();
	const a = f.start("a");
	await vi.waitFor(() => expect(f.children).toHaveLength(1));
	const initial = f.emitted.mock.calls.length;
	f.children[0]!.activity({ turns: 1, toolUses: 1, activity: "bash: npm test" });
	f.children[0]!.activity({ turns: 2 });
	expect(f.emitted.mock.calls.length).toBe(initial);
	await new Promise((resolve) => setTimeout(resolve, 520));
	expect(f.emitted.mock.calls.length).toBe(initial + 1);
	expect(f.manager.resolve(a.record.id)).toMatchObject({ turns: 2, toolUses: 1, activity: "bash: npm test" });
	f.children[0]!.finish({ turnLimitReached: true });
	await a.settled;
	expect(f.manager.resolve(a.record.id)).toMatchObject({ status: "completed", notes: ["stopped at the turn limit"] });
	f.manager.dispose();
});

it("withdraws a result fetched before the outbox flush", async () => {
	const f = await fixture();
	const a = f.start("read");
	await vi.waitFor(() => expect(f.children).toHaveLength(1));
	f.children[0]!.finish();
	await a.settled;
	expect(f.manager.resolve(a.record.id)?.delivery).toBe("pending");
	expect((await f.manager.result(a.record.id)).result?.content).toBe("report");
	expect(f.manager.resolve(a.record.id)?.delivery).toBe("read");
	f.manager.dispose();
});

it("persists lifecycle and delivery, but not activity updates", async () => {
	const f = await fixture();
	const run = f.start("audit");
	await vi.waitFor(() => expect(f.children).toHaveLength(1));
	expect(f.persisted.mock.calls.map((call) => call[0].status)).toEqual(["queued", "running", "running"]);
	const count = f.persisted.mock.calls.length;
	f.children[0]!.activity({ turns: 2, toolUses: 1, activity: "bash: test" });
	f.children[0]!.tokens(500);
	expect(f.persisted).toHaveBeenCalledTimes(count);
	f.children[0]!.finish();
	await run.settled;
	expect(f.persisted.mock.calls.at(-2)?.[0].status).toBe("completed");
	expect(f.persisted.mock.calls.at(-2)?.[1].content).toBe("report");
	expect(f.persisted.mock.calls.at(-1)?.[0].delivery).toBe("pending");
	await f.manager.result(run.record.id);
	expect(f.persisted.mock.calls.at(-1)?.[0].delivery).toBe("read");
	await f.manager.dispose();
});

it("folds the last record, restores results as held and resumes an interrupted child", async () => {
	const f = await fixture();
	const run = f.start("audit");
	await vi.waitFor(() => expect(f.children).toHaveLength(1));
	const path = f.children[0]!.handle.sessionPath!;
	const running = { ...f.manager.resolve(run.record.id)!, sessionPath: path };
	f.children[0]!.finish();
	await run.settled;
	const done = { ...f.manager.resolve(run.record.id)!, delivery: "pending" as const };
	const raw = [
		{ type: "custom", customType: "argon.subagent", data: { record: running } },
		{ type: "custom", customType: "other", data: {} },
		{ type: "custom", customType: "argon.subagent", data: { record: done, result: { content: "full report" } } },
	] as unknown as Parameters<typeof foldSubagentEntries>[0];
	const saved = foldSubagentEntries(raw);
	expect(saved).toHaveLength(1);
	expect(saved[0]?.record.status).toBe("completed");
	const notices = vi.fn();
	const writes = vi.fn();
	const rebuilt = new SubagentManager(
		f.deps,
		{ isRunning: () => false, lastRunOutcome: () => "completed", sendNotice: notices },
		vi.fn(),
		writes,
		async (record) => ({
			parentSessionId: "parent",
			parentBranch: [],
			agent: BUILTIN_AGENTS[0]!,
			task: record.prompt,
			cwd: f.dir,
			projectTrusted: false,
			description: record.description,
		}),
	);
	expect(rebuilt.rebuild(saved)[0]?.delivery).toBe("held");
	expect(notices).toHaveBeenCalledWith(
		expect.stringContaining("full report"),
		expect.objectContaining({ subagent: expect.objectContaining({ held: true }) }),
		{ deliverAs: "nextTurn", triggerTurn: false },
	);
	expect((await rebuilt.result(run.record.id)).result?.content).toBe("full report");
	const interruptedManager = new SubagentManager(
		f.deps,
		{ isRunning: () => true, lastRunOutcome: () => undefined, sendNotice: vi.fn() },
		vi.fn(),
		writes,
		async (record) => ({
			parentSessionId: "parent",
			parentBranch: [],
			agent: BUILTIN_AGENTS[0]!,
			task: record.prompt,
			cwd: f.dir,
			projectTrusted: false,
			description: record.description,
		}),
	);
	expect(interruptedManager.rebuild([{ record: running }])[0]?.status).toBe("interrupted");
	expect(writes).toHaveBeenCalledWith(expect.objectContaining({ status: "interrupted" }), undefined);
	expect(await interruptedManager.steer(run.record.id, "continue")).toBe("resumed");
	await vi.waitFor(() => expect(f.children).toHaveLength(2));
	expect(f.children[1]!.options.resumeSessionPath).toBe(path);
	f.children[1]!.finish();
	await interruptedManager.result(run.record.id, true);
	await Promise.all([rebuilt.dispose(), interruptedManager.dispose(), f.manager.dispose()]);
});

it("stops running and queued rounds when disposed", async () => {
	const f = await fixture();
	const running = f.start("running");
	const queued = f.start("queued");
	await vi.waitFor(() => expect(f.children).toHaveLength(1));
	await f.manager.dispose();
	expect(f.children[0]!.handle.abort).toHaveBeenCalledOnce();
	expect((await running.settled).status).toBe("aborted");
	expect((await queued.settled).status).toBe("aborted");
	expect(f.persisted.mock.calls.some(([record]) => record.status === "stopped")).toBe(true);
});

it("caps a child definition's permission mode at the parent mode", async () => {
	const f = await fixture();
	f.deps.getParentPermissionMode = () => "read-only";
	const run = f.manager.start({
		parentSessionId: "parent",
		parentBranch: [],
		agent: { ...BUILTIN_AGENTS[0]!, permissionMode: "full-access" },
		task: "audit",
		cwd: f.dir,
		projectTrusted: false,
		description: "audit",
	});
	await vi.waitFor(() => expect(f.children).toHaveLength(1));
	expect(f.children[0]!.options.permissionMode).toBe("read-only");
	f.children[0]!.finish();
	await run.settled;
	await f.manager.dispose();
});

it("persists delivered status and retains the report", async () => {
	const f = await fixture();
	const run = f.start("audit");
	await vi.waitFor(() => expect(f.children).toHaveLength(1));
	f.children[0]!.finish();
	await run.settled;
	f.manager.outbox.onTurnEnd();
	expect(f.persisted.mock.calls.at(-1)?.[0].delivery).toBe("delivered");
	const entries = f.persisted.mock.calls.map(([record, result], index) => ({
		type: "custom" as const,
		id: `${index}`,
		parentId: index ? `${index - 1}` : null,
		timestamp: new Date().toISOString(),
		customType: "argon.subagent",
		data: { record, ...(result ? { result } : {}) },
	}));
	const folded = foldSubagentEntries(entries);
	expect(folded[0]?.record.delivery).toBe("delivered");
	expect(folded[0]?.result?.content).toBe("report");
	await f.manager.dispose();
});

it("keeps another branch's active round from replacing the selected older round", async () => {
	const f = await fixture();
	const run = f.start("first");
	await vi.waitFor(() => expect(f.children).toHaveLength(1));
	f.children[0]!.finish();
	await run.settled;
	const first = { ...f.manager.resolve(run.record.id)! };
	expect(await f.manager.steer(run.record.id, "second")).toBe("resumed");
	await vi.waitFor(() => expect(f.children).toHaveLength(2));
	const second = { ...f.manager.resolve(run.record.id)! };
	f.manager.rebuild([{ record: first, result: { content: "first report" } }]);
	expect(f.manager.resolve(run.record.id)).toMatchObject({ round: 1, status: "completed" });
	const before = f.emitted.mock.calls.length;
	f.children[1]!.finish();
	await vi.waitFor(() => expect(f.manager.hasActive).toBe(false));
	expect(f.emitted.mock.calls.length).toBe(before);
	expect(f.manager.resolve(run.record.id)?.round).toBe(1);
	expect(f.manager.rebuild([{ record: second }])[0]).toMatchObject({ round: 2, status: "completed", delivery: "held" });
	expect((await f.manager.result(run.record.id)).result?.content).toBe("report");
	await f.manager.dispose();
});

it("enforces fork decisions, rejects model overrides, and restores forked rounds", async () => {
	const f = await fixture();
	f.deps.getSubagentSettings = () => ({ inheritContext: "always" });
	f.deps.captureFork = vi.fn(() => ({
		entries: [],
		promptOptions: {},
		activeTools: [],
		thinkingLevel: "off",
		config: {},
	}));
	const base = {
		parentSessionId: "parent",
		parentBranch: [],
		agent: {
			...BUILTIN_AGENTS[1]!,
			model: "ignored",
			thinking: "high" as const,
			extensions: false,
			mcp: false,
			skills: false,
		},
		task: "Trace",
		cwd: f.dir,
		projectTrusted: false,
		description: "Trace",
	};
	expect(() => f.manager.start({ ...base, modelOverride: "other" })).toThrow(/Drop model and thinking/);
	expect(() => f.manager.start({ ...base, thinkingOverride: "high" })).toThrow(/Drop model and thinking/);
	const run = f.manager.start({ ...base, inheritContextOverride: false });
	expect(run.record.inheritContext).toBe(true);
	expect(run.record.notes).toContain(
		"forked: agent model/tools/memory settings ignored, restrictions enforced at call time",
	);
	await vi.waitFor(() => expect(f.children).toHaveLength(1));
	const child = f.children[0]!;
	expect(child.options.fork).toBeDefined();
	expect(child.options.policy).toMatchObject({ blockSubagents: true, allowedTools: base.agent.tools });
	expect(vi.mocked(child.handle.runPrompt).mock.calls[0]?.[0]).toContain("Do not launch subagents.");
	child.finish();
	await run.settled;
	const saved = { ...f.manager.resolve(run.record.id)! };
	const result = { content: "report" };
	f.manager.rebuild([{ record: saved, result }]);
	expect(await f.manager.steer(run.record.id, "continue")).toBe("resumed");
	await vi.waitFor(() => expect(f.children).toHaveLength(2));
	expect(f.children[1]!.options.resumeSessionPath).toBe(child.handle.sessionPath);
	expect(vi.mocked(f.children[1]!.handle.runPrompt).mock.calls[0]?.[0]).toBe("continue");
	f.children[1]!.finish();
	await f.manager.result(run.record.id, true);
	await f.manager.dispose();
});

it("honors never over the call and permits non-fork thinking overrides", async () => {
	const f = await fixture();
	f.deps.getSubagentSettings = () => ({ inheritContext: "never" });
	f.deps.captureFork = vi.fn();
	const run = f.manager.start({
		parentSessionId: "parent",
		parentBranch: [],
		agent: BUILTIN_AGENTS[0]!,
		task: "work",
		cwd: f.dir,
		projectTrusted: false,
		description: "work",
		inheritContextOverride: true,
		thinkingOverride: "low",
	});
	expect(run.record.inheritContext).toBe(false);
	expect(f.deps.captureFork).not.toHaveBeenCalled();
	await vi.waitFor(() => expect(f.children).toHaveLength(1));
	expect(f.children[0]!.options.fork).toBeUndefined();
	expect(f.children[0]!.options.thinkingLevel).toBe("low");
	f.children[0]!.finish();
	await run.settled;
	await f.manager.dispose();
});

it("aborts get_subagent_result wait on signal without stopping the subagent", async () => {
	const f = await fixture();
	const run = f.manager.start({
		parentSessionId: "parent",
		parentBranch: [],
		agent: BUILTIN_AGENTS[0]!,
		task: "work",
		cwd: f.dir,
		projectTrusted: false,
		description: "work",
	});
	await vi.waitFor(() => expect(f.children).toHaveLength(1));
	const controller = new AbortController();
	const waiting = f.manager.result(run.record.id, true, controller.signal);
	controller.abort();
	await expect(waiting).rejects.toThrow("Aborted");
	expect(f.manager.resolve(run.record.id)?.status).toBe("running");
	f.children[0]!.finish();
	await run.settled;
	await f.manager.dispose();
});

it("resumes a finished subagent in foreground when requested", async () => {
	const f = await fixture();
	const run = f.manager.start({
		parentSessionId: "parent",
		parentBranch: [],
		agent: BUILTIN_AGENTS[0]!,
		task: "first",
		cwd: f.dir,
		projectTrusted: false,
		description: "first",
	});
	await vi.waitFor(() => expect(f.children).toHaveLength(1));
	f.children[0]!.finish();
	await run.settled;

	const resumed = await f.manager.steerDetailed(run.record.id, "second", false);
	expect(resumed.disposition).toBe("resumed");
	expect(resumed.record.mode).toBe("foreground");
	await vi.waitFor(() => expect(f.children).toHaveLength(2));
	f.children[1]!.finish();
	await resumed.settled;
	await f.manager.dispose();
});

it("persists result once per round and notes ignored fork memory/model settings", async () => {
	const f = await fixture();
	f.deps.getSubagentSettings = () => ({
		inheritContext: "always",
		models: { [BUILTIN_AGENTS[0]!.name]: { provider: "p", id: "m" } },
	});
	f.deps.captureFork = () => ({
		entries: [],
		promptOptions: {},
		activeTools: ["read"],
		thinkingLevel: "off",
		config: {},
	});
	const run = f.manager.start({
		parentSessionId: "parent",
		parentBranch: [],
		agent: { ...BUILTIN_AGENTS[0]!, memory: "user" },
		task: "work",
		cwd: f.dir,
		projectTrusted: false,
		description: "work",
	});
	expect(run.record.notes).toContain(
		"forked: agent model/tools/memory settings ignored, restrictions enforced at call time",
	);
	await vi.waitFor(() => expect(f.children).toHaveLength(1));
	f.children[0]!.finish();
	await run.settled;
	f.manager.outbox.onTurnEnd();
	const withResult = f.persisted.mock.calls.filter(([, result]) => result !== undefined);
	expect(withResult).toHaveLength(1);
	await f.manager.dispose();
});
