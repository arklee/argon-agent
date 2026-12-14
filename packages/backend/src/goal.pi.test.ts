import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoalState } from "@argon/shared";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import { SessionRegistry } from "./registry.ts";
import { ArgonSettingsStore } from "./settings.ts";

vi.mock("./magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));

async function setup() {
	const home = await mkdtemp(join(tmpdir(), "argon-goal-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	const agentDir = join(home, "agent");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(agentDir, "sessions"));
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
	const registry = await SessionRegistry.create({
		agentDir,
		argonHome: home,
		settings: new ArgonSettingsStore(home),
	});
	onTestFinished(() => registry.dispose());
	const faux = fauxProvider();
	registry.modelRuntime.registerNativeProvider(faux.provider);
	const managed = await registry.create(home);
	expect(managed.sessionPath).toContain(join(agentDir, "sessions"));
	managed.rename("Goal test");
	await managed.setModel(faux.getModel(), registry.modelRuntime);
	const session = (managed as unknown as { session: AgentSession }).session;
	expect(managed.snapshot().state.loadedExtensions).toContain("builtin:goal");
	expect(managed.listCommands().some((command) => command.name === "goal")).toBe(true);
	const goal = () => managed.snapshot().state.extensionStates?.["builtin:goal"] as GoalState | undefined;
	const send = (text: string) => managed.prompt({ text, clientMessageId: crypto.randomUUID() });
	const run = async (text: string) => {
		await send(text);
		await session.waitForIdle();
	};
	const act = (method: string, params: unknown = {}) => managed.callExtension("builtin:goal", method, params);
	return { registry, managed, session, faux, goal, send, run, act };
}

it("runs goals through pi boundaries, persists status and stops on blockers, budget and abort", async () => {
	const { registry, managed, session, faux, goal, send, run } = await setup();
	faux.setResponses([reply("progress"), reply(fauxToolCall("update_goal", { status: "complete" })), reply("done")]);
	await run("/goal finish the task");
	expect(goal()).toMatchObject({ status: "complete", objective: "finish the task", turns: 2 });
	expect(faux.state.callCount).toBe(3);
	expect(managed.snapshot().state.items.filter((i) => i.kind === "user")).toHaveLength(1);
	await managed.refreshProjectTrust(true);
	expect(goal()?.status).toBe("complete");
	faux.setResponses([reply("no"), reply("no"), reply("no")]);
	await run("/goal find the missing file");
	expect(goal()).toMatchObject({ status: "blocked", stopReason: "stalled", turns: 3 });
	expect(await managed.completeCommand("goal", "res")).toMatchObject([{ value: "resume" }]);
	await run("/goal clear");
	expect(goal()).toBeUndefined();
	faux.setResponses([reply(fauxToolCall("get_goal", {})), reply("must not run")]);
	await run("/goal --tokens 1 check logs");
	expect(goal()?.status).toBe("budget_limited");
	expect(faux.getPendingResponseCount()).toBe(1);
	await run("/goal resume");
	expect(goal()?.status).toBe("budget_limited");
	faux.setResponses([reply("still running")]);
	await send("/goal resume --tokens 50000");
	await run("/goal pause");
	expect(goal()).toMatchObject({ status: "paused", turns: 2, budget: 50000 });
	faux.setResponses([reply("running again")]);
	await send("/goal resume");
	await managed.abort();
	await session.waitForIdle();
	expect(goal()?.status).toBe("paused");
	await run("/goal complete");
	expect(goal()?.status).toBe("complete");
	faux.setResponses([reply("independent answer")]);
	await run("Something else");
	expect(goal()?.status).toBe("complete");
	expect(
		session.sessionManager
			.getBranch()
			.some((e) => e.type === "custom_message" && e.customType === "argon.goal.inactive"),
	).toBe(true);
	// Simulate a backend exit after writing an active goal, before settlement.
	session.sessionManager.appendCustomEntry("argon.goal", { ...goal(), status: "active" });
	session.sessionManager.appendCustomEntry("argon.goal.usage", { tokens: 12345, elapsedMs: 1234 });
	const path = managed.sessionPath!;
	const calls = faux.state.callCount;
	await registry.unload(managed.sessionId);
	const reopened = await registry.open(path);
	expect(reopened.snapshot().state.extensionStates?.["builtin:goal"]).toMatchObject({
		status: "paused",
		objective: "check logs",
		budget: 50000,
		tokens: 12345,
		elapsedMs: 1234,
		stopReason: "restored",
	});
	expect(faux.state.callCount).toBe(calls);

	// Goal RPC methods via argon:ui:serve ("builtin:goal")
	const reopenedSession = (reopened as unknown as { session: AgentSession }).session;
	const current = () => reopened.snapshot().state.extensionStates?.["builtin:goal"] as GoalState;
	const original = current();
	expect(original.actionRevision).toBeTypeOf("string");
	const compacting = vi.spyOn(reopenedSession, "isCompacting", "get").mockReturnValue(true);
	try {
		await expect(reopened.callExtension("builtin:goal", "resume", {})).rejects.toThrow("Pause the current run");
		expect(current()).toEqual(original);
	} finally {
		compacting.mockRestore();
	}
	const edit = (objective: string) =>
		reopened.callExtension("builtin:goal", "edit", {
			objective,
			expectedRevision: original.actionRevision,
		});
	await expect(edit("updated logs")).resolves.toEqual({ ok: true });
	expect(current().actionRevision).not.toBe(original.actionRevision);
	await expect(edit("stale edit")).rejects.toThrow("goal changed");
	expect(reopened.snapshot().state.extensionStates?.["builtin:goal"]).toMatchObject({
		status: "paused",
		objective: "updated logs",
	});
	faux.setResponses([reply("resumed via rpc")]);
	await expect(reopened.callExtension("builtin:goal", "resume", { budget: 60000 })).resolves.toEqual({
		ok: true,
	});
	await reopenedSession.waitForIdle();
	expect(reopened.snapshot().state.extensionStates?.["builtin:goal"]).toMatchObject({
		status: "paused",
		budget: 60000,
	});
	await expect(reopened.callExtension("builtin:goal", "complete", {})).resolves.toEqual({ ok: true });
	expect(reopened.snapshot().state.extensionStates?.["builtin:goal"]).toMatchObject({ status: "complete" });
	await expect(reopened.callExtension("builtin:goal", "clear", {})).resolves.toEqual({ ok: true });
	expect(reopened.snapshot().state.extensionStates?.["builtin:goal"]).toBeUndefined();
	await expect(reopened.callExtension("builtin:goal", "edit", { objective: "nope" })).rejects.toThrow();
}, 15000);

it.each(["pause", "clear", "complete", "abort"])("cancels startup on %s even before pi has a run", async (action) => {
	const { managed, session, faux, goal, send, act } = await setup();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const auth = vi
		.spyOn(session as unknown as { _validateModelAndAuth(): Promise<void> }, "_validateModelAndAuth")
		.mockImplementationOnce(async () => {
			entered.resolve();
			await release.promise;
		});
	faux.setResponses([reply("must not reach the provider")]);
	const started = send("/goal read logs");
	try {
		await entered.promise;
		if (action === "abort") await managed.abort();
		else await act(action, { expectedRevision: goal()?.actionRevision });
	} finally {
		auth.mockRestore();
		release.resolve();
	}
	await started;
	await session.waitForIdle();
	expect(faux.state.callCount).toBe(0);
	expect(goal()?.status).toBe(action === "clear" ? undefined : action === "complete" ? "complete" : "paused");
});

it("distinguishes provider quota from goal budgets and keeps ordinary continue separate", async () => {
	const { managed, session, faux, goal, run } = await setup();
	faux.setResponses([
		reply("", { stopReason: "error", errorMessage: "insufficient_quota" }),
		reply("just this turn"),
		reply("must not continue automatically"),
	]);
	await run("/goal check quota");
	expect(goal()).toMatchObject({ status: "paused", stopReason: "quota" });
	const stopped = goal();
	await managed.continueTurn({ clientMessageId: crypto.randomUUID() });
	await session.waitForIdle();
	expect(goal()).toEqual(stopped);
	expect(faux.getPendingResponseCount()).toBe(1);
});

it("keeps images and distinct text-only progress, and counts the final report", async () => {
	const { managed, session, faux, goal } = await setup();
	const image = {
		mimeType: "image/png",
		data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	};
	let userMessage: unknown;
	faux.setResponses([
		(context) => {
			userMessage = context.messages.find((m) => m.role === "user");
			return reply("outline");
		},
		reply("draft"),
		reply("proofread"),
		reply(fauxToolCall("update_goal", { status: "complete" })),
		reply("verified"),
	]);
	await managed.prompt({ text: "/goal describe this image", images: [image], clientMessageId: crypto.randomUUID() });
	await session.waitForIdle();
	expect(userMessage).toMatchObject({ content: [{ type: "text" }, { type: "image", data: expect.any(String) }] });
	expect(goal()).toMatchObject({ turns: 4, status: "complete" });
	const tokens = session.messages.reduce(
		(total, message) =>
			message.role === "assistant"
				? total + message.usage.input + message.usage.output + message.usage.cacheWrite
				: total,
		0,
	);
	expect(goal()?.tokens).toBe(tokens);
	const saved = session.sessionManager
		.getBranch()
		.findLast((e) => e.type === "custom" && e.customType === "argon.goal.usage");
	expect(saved).toMatchObject({ data: { tokens } });
});

it("steers an active run, rejects stale completion and stale client actions, and reopens a completed goal", async () => {
	const { session, faux, goal, run, act } = await setup();
	let revision: string | undefined;
	let nextContext = "";
	let oldStatus: string | undefined;
	faux.setResponses([
		async () => {
			revision = goal()?.actionRevision;
			await act("edit", { objective: "updated task", expectedRevision: revision });
			return reply(fauxToolCall("update_goal", { status: "complete" }));
		},
		(context) => {
			oldStatus = goal()?.status;
			nextContext = JSON.stringify(context.messages);
			return reply(fauxToolCall("update_goal", { status: "complete" }));
		},
		reply("verified"),
	]);
	await run("/goal original task");
	expect(oldStatus).toBe("active");
	expect(nextContext).toContain("updated task");
	expect(nextContext).toContain("objective changed");
	expect(goal()).toMatchObject({ status: "complete", objective: "updated task" });
	for (const method of ["pause", "resume", "clear", "complete", "edit"]) {
		await expect(act(method, { expectedRevision: revision })).rejects.toThrow("goal changed");
	}
	faux.setResponses([reply(fauxToolCall("update_goal", { status: "complete" })), reply("checked again")]);
	await act("resume", { expectedRevision: goal()?.actionRevision });
	await session.waitForIdle();
	expect(goal()).toMatchObject({ status: "complete", turns: 2 });
});
