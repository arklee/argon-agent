import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GoalState } from "@argon/shared";
import { fauxProvider, fauxToolCall, fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { SessionRegistry } from "./registry.ts";
import { ArgonSettingsStore } from "./settings.ts";

vi.mock("./magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));

it("runs goals through pi boundaries, persists status and stops on blockers, budget and abort", async () => {
	const home = await mkdtemp(join(tmpdir(), "argon-goal-"));
	let registry: SessionRegistry | undefined;
	try {
		registry = await SessionRegistry.create({
			agentDir: join(home, "agent"),
			argonHome: home,
			settings: new ArgonSettingsStore(home),
		});
		const faux = fauxProvider();
		registry.modelRuntime.registerNativeProvider(faux.provider);
		const managed = await registry.create(home);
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
		faux.setResponses([reply("progress"), reply(fauxToolCall("update_goal", { status: "complete" })), reply("done")]);
		await run("/goal finish the task");
		expect(goal()).toMatchObject({ status: "complete", objective: "finish the task", turns: 2 });
		expect(faux.state.callCount).toBe(3);
		expect(managed.snapshot().state.items.filter((i) => i.kind === "user")).toHaveLength(1);
		await managed.refreshProjectTrust(true);
		expect(goal()?.status).toBe("complete");
		faux.setResponses([reply("no"), reply("no"), reply("no")]);
		await run("/goal find the missing file");
		expect(goal()).toMatchObject({ status: "blocked", turns: 3 });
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
		const path = managed.sessionPath!;
		const calls = faux.state.callCount;
		await registry.unload(managed.sessionId);
		const reopened = await registry.open(path);
		expect(reopened.snapshot().state.extensionStates?.["builtin:goal"]).toMatchObject({
			status: "paused",
			objective: "check logs",
			budget: 50000,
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
	} finally {
		await registry?.dispose();
		await rm(home, { recursive: true, force: true });
	}
}, 15000);
