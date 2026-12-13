import { existsSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubagentRecord, SystemNotificationEvent } from "@argon/shared";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AutoCheckin } from "../src/auto-checkin.ts";
import type { ExecSessionManager } from "../src/exec-session-manager.ts";
import type { InteractionBroker } from "../src/interactions.ts";
import { getLogLevel, setLogLevel } from "../src/log.ts";
import { ManagedSession } from "../src/managed-session.ts";
import { SessionRegistry } from "../src/registry.ts";
import { sessionIdleUnloadMs } from "../src/runtime.ts";
import { SearchTools } from "../src/search-tools.ts";
import { ArgonSettingsStore } from "../src/settings.ts";
import { subagentSessionDir } from "../src/subagent/index.ts";
import { UploadsGc } from "../src/uploads-gc.ts";

vi.mock("../src/magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe("idle session unloading", () => {
	const idleMs = 100;
	let home: string;
	let agentDir: string;
	let activeRegistry: SessionRegistry | undefined;

	beforeEach(() => {
		home = mkdtempSync(join(tmpdir(), "argon-idle-"));
		agentDir = join(home, "agent");
		vi.stubEnv("ARGON_HOME", home);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(agentDir, "sessions"));
		vi.stubEnv("MAGPIE_PI_EMBEDDED", "1");
		// Keep unrelated downloads and periodic jobs off the test clock.
		vi.spyOn(SearchTools.prototype, "start").mockResolvedValue(undefined);
		vi.spyOn(AutoCheckin.prototype, "start").mockImplementation(() => {});
		vi.spyOn(UploadsGc.prototype, "start").mockImplementation(() => {});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	});

	afterEach(async () => {
		await activeRegistry?.dispose();
		activeRegistry = undefined;
		rmSync(home, { recursive: true, force: true });
	});

	async function setup(idleUnloadMs = idleMs) {
		const registry = await SessionRegistry.create({
			agentDir,
			argonHome: home,
			settings: new ArgonSettingsStore(home),
			idleUnloadMs,
		});
		activeRegistry = registry;
		const faux = fauxProvider({ api: "faux" });
		registry.modelRuntime.registerNativeProvider(faux.provider);
		const unloaded = vi.fn();
		registry.onGlobalEvent((event) => {
			if (event.type === "session_unloaded") unloaded(event.sessionId);
		});
		const session = await registry.open(transcript());
		return { registry, session, faux, unloaded };
	}

	// A real pi transcript lets registration itself start the timer, without a subsequent run or detach.
	function transcript(dir?: string) {
		const manager = SessionManager.create(home, dir);
		const reply = fauxAssistantMessage("Hi");
		manager.appendModelChange(reply.provider, reply.model);
		manager.appendSessionInfo("Test");
		manager.appendMessage({ role: "user", content: "Hello", timestamp: Date.now() });
		manager.appendMessage(reply);
		return manager.getSessionFile()!;
	}

	it("unloads and broadcasts at the original deadline even after an unrelated session event", async () => {
		const { registry, session, unloaded } = await setup();
		expect(session.canIdleUnload).toBe(true);
		await vi.advanceTimersByTimeAsync(idleMs - 1);
		session.rename("Renamed");
		expect(registry.get(session.sessionId)).toBe(session);
		expect(unloaded).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(registry.get(session.sessionId)).toBeUndefined();
		expect(unloaded).toHaveBeenCalledExactlyOnceWith(session.sessionId);
	});

	it("starts a full grace period on the last detach and cancels it on reattach", async () => {
		const { registry, session } = await setup();
		const detach = session.subscribeClient(vi.fn());
		const detachOther = session.subscribeClient(vi.fn());
		detach();
		expect(session.canIdleUnload).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(idleMs);
		expect(registry.get(session.sessionId)).toBe(session);

		detachOther();
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(idleMs - 1);
		const detachAgain = session.subscribeClient(vi.fn());
		expect(vi.getTimerCount()).toBe(0);
		detachAgain();
		await vi.advanceTimersByTimeAsync(idleMs - 1);
		expect(registry.get(session.sessionId)).toBe(session);
		await vi.advanceTimersByTimeAsync(1);
		expect(registry.get(session.sessionId)).toBeUndefined();
	});

	it("retains a new session without a file and a persisted read-only subagent", async () => {
		const { registry, session, unloaded } = await setup();
		const blank = await registry.create(home);
		const child = await registry.open(transcript(subagentSessionDir(agentDir, home)));
		expect(existsSync(blank.sessionPath!)).toBe(false);
		expect(child.isReadOnly).toBe(true);
		expect(blank.canIdleUnload).toBe(false);
		expect(child.canIdleUnload).toBe(false);
		await vi.advanceTimersByTimeAsync(idleMs * 2);
		expect(unloaded).toHaveBeenCalledExactlyOnceWith(session.sessionId);
		expect(registry.get(blank.sessionId)).toBe(blank);
		expect(registry.get(child.sessionId)).toBe(child);
	});

	function listen(registry: SessionRegistry) {
		const events: SystemNotificationEvent[] = [];
		registry.onGlobalEvent((event) => {
			if (event.type === "system_notification") events.push(event);
		});
		return events;
	}

	it("broadcasts concurrent parent interactions once, live only, without their contents", async () => {
		const { registry, session } = await setup();
		const first = listen(registry);
		const second = listen(registry);
		const { broker } = session as unknown as { broker: InteractionBroker };
		const seq = session.snapshot().seq;
		const answers = ["one", "two"].map((id) =>
			broker.request(
				{ kind: "confirm", title: "secret", message: "secret", subagent: { id, handle: id } },
				{ fallback: { confirmed: false } },
			),
		);
		const ids = session.snapshot().state.pendingInteractions.map((i) => i.id);
		for (const id of [...ids].reverse()) session.respond(id, { confirmed: true });
		await Promise.all(answers);
		const target = { sessionId: session.sessionId, sessionPath: session.sessionPath };
		expect(first.map((e) => e.notice)).toEqual([
			...ids.map((interactionId) => ({ ...target, kind: "input_requested", interactionId, inputKind: "confirm" })),
			...[...ids].reverse().map((interactionId) => ({ ...target, kind: "input_resolved", interactionId })),
		]);
		expect(new Set(first.map((e) => e.eventId)).size).toBe(4);
		expect(first).toEqual(second);
		const reconnect = listen(registry);
		expect(JSON.stringify([session.snapshot(), session.eventsSince(seq)])).not.toContain("system_notification");
		expect(reconnect).toEqual([]);
	});

	it("waits through outbox batching and slow triggerTurn startup without unloading or double reporting", async () => {
		const { registry, session } = await setup();
		const events = listen(registry);
		const driver = session as unknown as {
			session: AgentSession;
			handlePiEvent(event: unknown): void;
			emit(event: unknown): void;
		};
		const active = vi.spyOn(session, "hasActiveSubagents", "get");
		const send = vi.spyOn(driver.session, "sendCustomMessage");
		driver.handlePiEvent({ type: "agent_start" });
		for (const id of ["one", "two"]) {
			active.mockReturnValue(true);
			driver.handlePiEvent({ type: "agent_settled", aborted: false });
			const done = Promise.withResolvers<void>();
			send.mockReturnValueOnce(done.promise);
			active.mockReturnValue(false);
			const record = { id, handle: id, agent: "worker", status: "completed" } as SubagentRecord;
			driver.emit({ type: "subagent_changed", subagent: { ...record } });
			session.subagentManager!.outbox.enqueue(record, "report");
			await vi.advanceTimersByTimeAsync(750);
			expect(registry.get(session.sessionId)).toBe(session);
			expect(events).toHaveLength(1);
			driver.handlePiEvent({ type: "agent_start" });
			done.resolve();
			await vi.advanceTimersByTimeAsync(0);
		}
		driver.handlePiEvent({ type: "agent_settled", aborted: false });
		expect(send).toHaveBeenCalledTimes(2);
		expect(events.map((e) => e.notice)).toMatchObject([
			{ kind: "work_started", workId: expect.any(String) },
			{ kind: "work_ended", result: "completed", workId: expect.any(String) },
		]);
		expect(events[0]!.notice).toHaveProperty("workId", (events[1]!.notice as { workId: string }).workId);
	});

	it("keeps a goal continuation inside one work unit and reports /goal pause as stopped", async () => {
		const { registry, session, faux } = await setup();
		const { provider, id } = faux.getModel();
		await session.setModel({ provider, id }, registry.modelRuntime);
		const events = listen(registry);
		const continued = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		faux.setResponses([
			fauxAssistantMessage("First pass"),
			async () => {
				continued.resolve();
				await release.promise;
				return fauxAssistantMessage("Second pass");
			},
		]);
		try {
			await session.prompt({ text: "/goal Keep working", clientMessageId: "goal" });
			await continued.promise;
			expect(events.map((e) => e.notice.kind)).toEqual(["work_started"]);
			const pause = session.prompt({ text: "/goal pause", clientMessageId: "pause" });
			await vi.advanceTimersByTimeAsync(0);
			release.resolve();
			await pause;
			expect(events.map((e) => e.notice)).toMatchObject([
				{ kind: "work_started" },
				{ kind: "work_ended", result: "stopped" },
			]);
		} finally {
			release.resolve();
		}
	});

	it.each([true, false])("ends immediately and ignores later held child results (aborted: %s)", async (aborted) => {
		const { registry, session } = await setup(0);
		const events = listen(registry);
		const driver = session as unknown as { handlePiEvent(event: unknown): void; currentRunAssistantError: boolean };
		const active = vi.spyOn(session, "hasActiveSubagents", "get");
		driver.handlePiEvent({ type: "agent_start" });
		active.mockReturnValue(true);
		driver.currentRunAssistantError = true;
		driver.handlePiEvent({ type: "agent_settled", aborted });
		expect(events.map((e) => e.notice)).toMatchObject([
			{ kind: "work_started" },
			{ kind: "work_ended", result: aborted ? "stopped" : "error" },
		]);
		active.mockReturnValue(false);
		const record = { id: "one", handle: "one", agent: "worker", status: "completed" } as SubagentRecord;
		session.subagentManager!.outbox.enqueue(record, "report");
		session.rename("After stop");
		await vi.advanceTimersByTimeAsync(500);
		expect(record.delivery).toBe("held");
		expect(events).toHaveLength(2);
	});

	it("distinguishes rapid runs, goal abort, a late stop racing settle, failure and deletion", async () => {
		const { registry, session } = await setup();
		const events = listen(registry);
		const driver = session as unknown as { handlePiEvent(event: unknown): void; currentRunAssistantError: boolean };
		for (const result of ["completed", "completed", "abort", "race", "error", "delete"]) {
			driver.handlePiEvent({ type: "agent_start" });
			if (result === "delete") {
				await registry.unload(session.sessionId, true);
				break;
			}
			if (result === "race") await session.abort();
			driver.currentRunAssistantError = result === "error";
			driver.handlePiEvent({ type: "agent_settled", aborted: result === "abort" });
		}
		const starts = events.flatMap(({ notice: n }) => (n.kind === "work_started" ? [n.workId] : []));
		const ends = events.flatMap(({ notice: n }) => (n.kind === "work_ended" ? [n] : []));
		expect(new Set(starts).size).toBe(6);
		expect(ends.map((n) => n.workId)).toEqual(starts);
		expect(ends.map((n) => n.result)).toEqual(["completed", "completed", "stopped", "stopped", "error", "stopped"]);
	});

	it("waits for a pending interaction to be answered before counting idle time", async () => {
		const { registry, session } = await setup();
		const { broker } = session as unknown as { broker: InteractionBroker };
		const answer = broker.request(
			{ kind: "confirm", title: "Confirm", message: "Continue?" },
			{ fallback: { confirmed: false } },
		);
		expect(session.canIdleUnload).toBe(false);
		await vi.advanceTimersByTimeAsync(idleMs);
		expect(registry.get(session.sessionId)).toBe(session);
		session.respond(session.snapshot().state.pendingInteractions[0]!.id, { confirmed: true });
		await expect(answer).resolves.toEqual({ confirmed: true });
		await vi.advanceTimersByTimeAsync(idleMs);
		expect(registry.get(session.sessionId)).toBeUndefined();
	});

	it.each(["followUp", "steer"] as const)("retains an otherwise idle session with queued %s", async (method) => {
		const { registry, session } = await setup();
		const pi = (session as unknown as { session: AgentSession }).session;
		await pi[method]("Later");
		expect(session.isRunning).toBe(false);
		expect(session.canIdleUnload).toBe(false);
		await vi.advanceTimersByTimeAsync(idleMs);
		expect(registry.get(session.sessionId)).toBe(session);
		session.clearQueue();
		await vi.advanceTimersByTimeAsync(idleMs);
		expect(registry.get(session.sessionId)).toBeUndefined();
	});

	it("ends work on abort but retains a paused shell result across idle deadlines", async () => {
		const { registry, session } = await setup();
		const events = listen(registry);
		const driver = session as unknown as { execSessions: ExecSessionManager; handlePiEvent(event: unknown): void };
		expect(session.canIdleUnload).toBe(true);
		driver.handlePiEvent({ type: "agent_start" });
		const done = Promise.withResolvers<{ exitCode: number }>();
		const start = driver.execSessions.start(() => done.promise, { yield_time_ms: 250 }, undefined, {
			toolCallId: "shell",
			cmd: "watch",
		});
		await vi.advanceTimersByTimeAsync(250);
		await start;
		done.resolve({ exitCode: 0 });
		await vi.advanceTimersByTimeAsync(0);
		expect(session.hasPendingContinuation).toBe(true);
		driver.handlePiEvent({ type: "agent_settled", aborted: true });
		await vi.advanceTimersByTimeAsync(500);
		expect(events.map((e) => e.notice)).toMatchObject([
			{ kind: "work_started" },
			{ kind: "work_ended", result: "stopped" },
		]);
		expect(session.hasPendingContinuation).toBe(false);
		expect(session.canIdleUnload).toBe(false);
		expect(registry.get(session.sessionId)).toBe(session);
		expect(driver.execSessions.takeCompletions()).toHaveLength(1);
		expect(session.canIdleUnload).toBe(true);
	});

	it("keeps a disconnected command across idle deadlines and starts a fresh grace period on exit", async () => {
		const grace = 300_000;
		const { registry, session } = await setup(grace);
		const detach = session.subscribeClient(vi.fn());
		const manager = (session as unknown as { execSessions: ExecSessionManager }).execSessions;
		const done = Promise.withResolvers<{ exitCode: number }>();
		const first = manager.start(
			(signal, onData) => {
				onData(Buffer.from("start"));
				signal.addEventListener("abort", () => done.resolve({ exitCode: 143 }));
				return done.promise;
			},
			{ yield_time_ms: 250 },
		);
		await vi.advanceTimersByTimeAsync(250);
		const { session_id } = await first;
		detach();
		await vi.advanceTimersByTimeAsync(grace + 1);
		expect(registry.get(session.sessionId)).toBe(session);
		expect(session.canIdleUnload).toBe(false);
		done.resolve({ exitCode: 7 });
		expect(await manager.poll({ session_id: session_id! })).toMatchObject({ exit_code: 7 });
		await vi.advanceTimersByTimeAsync(grace - 1);
		expect(registry.get(session.sessionId)).toBe(session);
		await vi.advanceTimersByTimeAsync(1);
		expect(registry.get(session.sessionId)).toBeUndefined();
	});

	it("keeps a real turn loaded until it settles and then starts a new grace period", async () => {
		const { registry, session, faux } = await setup();
		// Native provider registration refreshes availability asynchronously. Pin this turn to the fixture.
		const { provider, id } = faux.getModel();
		await session.setModel({ provider, id }, registry.modelRuntime);
		const requested = Promise.withResolvers<void>();
		const reply = Promise.withResolvers<void>();
		faux.setResponses([
			async () => {
				requested.resolve();
				await reply.promise;
				return fauxAssistantMessage("Done");
			},
		]);
		const settled = new Promise<void>((resolve) => {
			const off = session.subscribe(({ event }) => {
				if (event.type !== "run_settled") return;
				off();
				resolve();
			});
		});
		try {
			expect(await session.prompt({ text: "Continue", clientMessageId: "next" })).toBe("started");
			await requested.promise;
			expect(session.isRunning).toBe(true);
			expect(session.canIdleUnload).toBe(false);
			await vi.advanceTimersByTimeAsync(idleMs * 2);
			expect(registry.get(session.sessionId)).toBe(session);
		} finally {
			reply.resolve();
		}
		await settled;
		expect(session.lastRunOutcome).toBe("completed");
		await vi.advanceTimersByTimeAsync(idleMs - 1);
		expect(registry.get(session.sessionId)).toBe(session);
		await vi.advanceTimersByTimeAsync(1);
		expect(registry.get(session.sessionId)).toBeUndefined();
	});

	it("restarts the grace period when prompt preflight finishes without a run event", async () => {
		const { registry, session } = await setup();
		const pi = (session as unknown as { session: AgentSession }).session;
		const preflight = Promise.withResolvers<void>();
		vi.spyOn(pi, "prompt").mockReturnValueOnce(preflight.promise);
		const result = session.prompt({ text: "/handled", clientMessageId: "command" });
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(session.canIdleUnload).toBe(false);
			expect(vi.getTimerCount()).toBe(0);
			await vi.advanceTimersByTimeAsync(idleMs);
			expect(registry.get(session.sessionId)).toBe(session);
		} finally {
			preflight.resolve();
		}
		expect(await result).toBe("handled");
		await vi.advanceTimersByTimeAsync(idleMs);
		expect(registry.get(session.sessionId)).toBeUndefined();
	});

	it("cancels the timer during a trust refresh and re-arms after extensions reload", async () => {
		const { registry, session } = await setup();
		await vi.advanceTimersByTimeAsync(idleMs - 1);
		const refresh = session.refreshProjectTrust(true);
		expect(session.canIdleUnload).toBe(false);
		expect(vi.getTimerCount()).toBe(0);
		await refresh;
		await vi.advanceTimersByTimeAsync(idleMs - 1);
		expect(registry.get(session.sessionId)).toBe(session);
		await vi.advanceTimersByTimeAsync(1);
		expect(registry.get(session.sessionId)).toBeUndefined();
	});

	it("honors a delay beyond the maximum Node timeout", async () => {
		const maxTimeout = 2_147_483_647;
		const { registry, session } = await setup(maxTimeout + idleMs);
		await vi.advanceTimersByTimeAsync(maxTimeout);
		expect(registry.get(session.sessionId)).toBe(session);
		await vi.advanceTimersByTimeAsync(idleMs);
		expect(registry.get(session.sessionId)).toBeUndefined();
	});

	it("rechecks eligibility at expiry and waits for a new event to re-arm", async () => {
		const { registry, session } = await setup();
		const path = session.sessionPath!;
		// Moving the file out of the way changes eligibility without notifying the registry.
		renameSync(path, `${path}.away`);
		await vi.advanceTimersByTimeAsync(idleMs);
		expect(registry.get(session.sessionId)).toBe(session);
		renameSync(`${path}.away`, path);
		await vi.advanceTimersByTimeAsync(idleMs);
		expect(registry.get(session.sessionId)).toBe(session);
		session.rename("Back");
		await vi.advanceTimersByTimeAsync(idleMs - 1);
		expect(registry.get(session.sessionId)).toBe(session);
		await vi.advanceTimersByTimeAsync(1);
		expect(registry.get(session.sessionId)).toBeUndefined();
	});

	it("postpones an expired timer while package resources are in use", async () => {
		const { registry, session } = await setup();
		await registry.withPackageResources(async () => {
			await vi.advanceTimersByTimeAsync(idleMs);
			expect(registry.get(session.sessionId)).toBe(session);
		});
		await vi.advanceTimersByTimeAsync(idleMs);
		expect(registry.get(session.sessionId)).toBeUndefined();
	});

	it("disables idle unloading when the delay is zero", async () => {
		const { registry, session, unloaded } = await setup(0);
		expect(session.canIdleUnload).toBe(true);
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(registry.get(session.sessionId)).toBe(session);
		expect(unloaded).not.toHaveBeenCalled();
	});

	it("waits for disposal and the unload broadcast before reopening the same path", async () => {
		const { registry, session, unloaded } = await setup();
		const path = session.sessionPath!;
		const dispose = session.dispose.bind(session);
		const release = Promise.withResolvers<void>();
		vi.spyOn(session, "dispose").mockImplementationOnce(async () => {
			await dispose();
			await release.promise;
		});
		const load = vi.spyOn(ManagedSession, "load");
		const unloading = registry.unload(session.sessionId);
		const reopening = registry.open(path);
		try {
			await vi.advanceTimersByTimeAsync(0);
			expect(registry.get(session.sessionId)).toBeUndefined();
			expect(vi.getTimerCount()).toBe(0);
			expect(load).not.toHaveBeenCalled();
			expect(unloaded).not.toHaveBeenCalled();
		} finally {
			release.resolve();
		}
		await unloading;
		const fresh = await reopening;
		expect(unloaded).toHaveBeenCalledBefore(load);
		expect(fresh).not.toBe(session);
		expect(fresh.sessionId).toBe(session.sessionId);
		expect(registry.get(session.sessionId)).toBe(fresh);
		expect(() => session.subscribeClient(vi.fn())).toThrow(expect.objectContaining({ code: "not_found" }));
	});

	it("clears the pending idle timer on registry disposal without broadcasting an unload", async () => {
		const { registry, unloaded } = await setup();
		expect(vi.getTimerCount()).toBe(1);
		await registry.dispose();
		activeRegistry = undefined;
		expect(vi.getTimerCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(idleMs);
		expect(unloaded).not.toHaveBeenCalled();
	});
});

describe("ARGON_SESSION_IDLE_UNLOAD_MS", () => {
	const originalLevel = getLogLevel();
	beforeEach(() => setLogLevel("warn"));
	afterEach(() => setLogLevel(originalLevel));

	it.each([
		[undefined, undefined],
		["0", 0],
		[" 1500 ", 1500],
		["2147483648", 2147483648],
	] as const)("parses %s without warning", (raw, expected) => {
		const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		vi.stubEnv("ARGON_SESSION_IDLE_UNLOAD_MS", raw);
		expect(sessionIdleUnloadMs()).toBe(expected);
		expect(stderr).not.toHaveBeenCalled();
	});

	it.each(["", "  ", "-1", "1.5", "1e3", "10ms", "9007199254740992"])("warns and uses the default for %j", (raw) => {
		const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		vi.stubEnv("ARGON_SESSION_IDLE_UNLOAD_MS", raw);
		expect(sessionIdleUnloadMs()).toBeUndefined();
		expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/warn.*ARGON_SESSION_IDLE_UNLOAD_MS/));
	});
});
