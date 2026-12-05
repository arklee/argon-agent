import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySessionEvent, createEmptySessionState, type SessionEvent } from "@argon/shared";
import { type ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { InteractionBroker } from "../src/interactions.ts";
import { ManagedSession } from "../src/managed-session.ts";
import { createHandlers } from "../src/server.ts";
import type { SpawnChildSessionOptions } from "../src/subagent/runner.ts";
import { projectHistory } from "../src/translate.ts";

const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Use the real runner and orchestration with an isolated pi session tree and controllable child. */
async function fixture() {
	const dir = await mkdtemp(join(tmpdir(), "argon-mention-"));
	dirs.push(dir);
	const manager = SessionManager.inMemory(dir);
	let finish!: (result: { content: string; tokens: number; branch: []; stopReason?: string }) => void;
	const childPrompt = new Promise<{ content: string; tokens: number; branch: []; stopReason?: string }>((resolve) => {
		finish = resolve;
	});
	const child = {
		sessionId: "child",
		sessionPath: undefined,
		modelLabel: undefined,
		thinkingLevel: "off",
		setSessionName: vi.fn(),
		runPrompt: vi.fn(() => childPrompt),
		abort: vi.fn(async () => {
			finish({ content: "stopped", tokens: 0, branch: [], stopReason: "aborted" });
		}),
	};
	const spawn = vi.fn(async (_options: SpawnChildSessionOptions) => child);
	const session = {
		sessionManager: manager,
		isStreaming: false,
		prompt: vi.fn(async (_text: string, options: { preflightResult: (disposition: "started") => void }) => {
			options.preflightResult("started");
		}),
		abort: vi.fn(async () => {}),
		sendCustomMessage: vi.fn(
			async (message: { customType: string; content: string; display: boolean; details: unknown }) => {
				manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
			},
		),
	};
	const managed = Object.create(ManagedSession.prototype) as ManagedSession;
	const events: SessionEvent[] = [];
	const internals = {
		runtime: { session },
		state: createEmptySessionState({ sessionId: "parent", cwd: dir }),
		promptResults: new Map(),
		mentionQueue: [],
		promptPreflights: 0,
		broker: new InteractionBroker({ onRequested: () => {}, onResolved: () => {} }),
		applyPendingProjectTrust: vi.fn(async () => {}),
		resumePendingChanges: vi.fn(),
		subagentDeps: {
			agentDir: dir,
			argonHome: dir,
			modelRuntime: {} as ModelRuntime,
			getSubagentSettings: () => ({ customize: false }),
			getParentPermissionMode: () => "ask" as const,
			spawnChildSession: spawn,
			releaseChildSession: vi.fn(),
			confirmProjectAgents: vi.fn(async () => true),
		},
		emit: (event: SessionEvent) => {
			events.push(event);
			internals.state = applySessionEvent(internals.state, event);
			Object.assign(managed, { state: internals.state });
		},
	};
	Object.assign(managed, internals);
	return {
		managed,
		internals,
		session,
		manager,
		events,
		spawn,
		child,
		finish: () => finish({ content: "report", tokens: 7, branch: [] }),
	};
}

it("runs a mention once, reports busy, queues prompts, and persists replayable items without a parent model turn", async () => {
	const f = await fixture();
	const params = { clientMessageId: "mention-id", target: "Explore", text: "audit" };
	const first = f.managed.mentionSubagent(params);
	expect(f.managed.mentionSubagent(params)).toBe(first);
	expect(await first).toBe("started");
	await vi.waitFor(() => expect(f.spawn).toHaveBeenCalledOnce());
	expect(f.managed.isRunning).toBe(true);
	expect(f.session.prompt).not.toHaveBeenCalled();
	await expect(f.managed.mentionSubagent({ ...params, clientMessageId: "other" })).rejects.toMatchObject({
		code: "conflict",
	});
	expect(await f.managed.prompt({ clientMessageId: "next", text: "follow up" })).toBe("queued");
	expect(f.internals.state.queue.followUp).toEqual(["follow up"]);
	expect(f.session.prompt).not.toHaveBeenCalled();
	f.finish();
	await vi.waitFor(() => expect(f.session.sendCustomMessage).toHaveBeenCalledOnce());
	await vi.waitFor(() => expect(f.managed.isRunning).toBe(false));
	expect(f.session.prompt).toHaveBeenCalledOnce();
	expect(f.session.prompt.mock.calls[0]?.[0]).toBe("follow up");
	expect(f.managed.hasUserMessage()).toBe(false);
	const history = projectHistory(f.manager.getBranch());
	expect(history.items).toEqual(f.internals.state.items);
	expect(history.toolResults[0]?.display).toEqual(Object.values(f.internals.state.tools)[0]?.display);
	expect(f.session.sendCustomMessage.mock.calls[0]?.[0].content).toContain("User ran @Explore with: audit");
	expect(f.session.sendCustomMessage.mock.calls[0]?.[0].content).toContain("report");
	await f.managed.mentionSubagent(params);
	expect(f.spawn).toHaveBeenCalledOnce();
});

it("aborts the child through the parent and settles the synthetic tool with an error", async () => {
	const f = await fixture();
	await f.managed.mentionSubagent({ clientMessageId: "stop", target: "Explore", text: "explore" });
	await vi.waitFor(() => expect(f.child.runPrompt).toHaveBeenCalledOnce());
	await f.managed.abort();
	expect(f.child.abort).toHaveBeenCalledOnce();
	expect(f.managed.isRunning).toBe(false);
	expect(Object.values(f.internals.state.tools)[0]?.status).toBe("error");
	expect(projectHistory(f.manager.getBranch()).toolResults[0]?.isError).toBe(true);
});

it("rejects unknown targets and supports retrying their client id", async () => {
	const f = await fixture();
	await expect(
		f.managed.mentionSubagent({ clientMessageId: "retry", target: "missing", text: "work" }),
	).rejects.toMatchObject({ code: "bad_request" });
	expect(await f.managed.mentionSubagent({ clientMessageId: "retry", target: "Explore", text: "work" })).toBe(
		"started",
	);
	f.finish();
	await vi.waitFor(() => expect(f.managed.isRunning).toBe(false));
});

it("routes mentions without saving project defaults and permits only text steering on read-only children", async () => {
	const mentionSubagent = vi.fn(async () => "started");
	const steerSubagent = vi.fn(async () => "queued");
	const saveProjectDefaults = vi.fn();
	const session = { isReadOnly: false, mentionSubagent, steerSubagent };
	const handlers = createHandlers({ require: () => session, saveProjectDefaults } as never, {} as never, {} as never);
	await handlers["subagents.mention"](
		{ sessionId: "parent", clientMessageId: "id", target: "Explore", text: "audit" },
		{} as never,
	);
	expect(saveProjectDefaults).not.toHaveBeenCalled();
	session.isReadOnly = true;
	const prompt = {
		sessionId: "child",
		clientMessageId: "steer-id",
		text: "focus",
		streamingBehavior: "steer" as const,
	};
	expect(await handlers["sessions.prompt"](prompt, {} as never)).toEqual({ disposition: "queued" });
	expect(steerSubagent).toHaveBeenCalledWith("focus", "steer-id");
	await expect(
		handlers["sessions.prompt"]({ ...prompt, streamingBehavior: "followUp" }, {} as never),
	).rejects.toMatchObject({ code: "bad_request" });
	await expect(
		handlers["sessions.setThinkingLevel"]({ sessionId: "child", level: "high" }, {} as never),
	).rejects.toMatchObject({ code: "bad_request" });
});

it("steers only a currently streaming child and deduplicates steering requests", async () => {
	const f = await fixture();
	const steer = vi.fn(async () => {});
	Object.assign(f.session, { steer, isStreaming: false });
	Object.assign(f.managed, { subagentConfig: {} });
	await expect(f.managed.steerSubagent("focus", "steer")).rejects.toMatchObject({ code: "bad_request" });
	f.session.isStreaming = true;
	await Promise.all([f.managed.steerSubagent("focus", "steer"), f.managed.steerSubagent("focus", "steer")]);
	expect(steer).toHaveBeenCalledOnce();
});
