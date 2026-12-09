import { expect, it, vi } from "vitest";
import { ManagedSession } from "../src/managed-session.ts";
import { BUILTIN_AGENTS } from "../src/subagent/agents.ts";

it("starts mentions while busy and steers existing handles idempotently", async () => {
	const record = { id: "abc123", handle: "explore" };
	const manager = {
		resolve: vi.fn((target: string) => (target === "explore" ? record : undefined)),
		start: vi.fn(() => ({ record })),
		steer: vi.fn(async () => "steered" as const),
	};
	const sendCustomMessage = vi.fn(async () => {});
	const managed = Object.create(ManagedSession.prototype) as ManagedSession;
	Object.assign(managed, {
		mentionResults: new Map(),
		subagentManager: manager,
		subagentDeps: {
			agentDir: "/tmp",
			getSubagentSettings: () => ({ customize: false }),
			confirmProjectAgents: async () => true,
		},
		state: { sessionId: "parent", cwd: "/tmp", status: "running" },
		runtime: { session: { isStreaming: true, sessionManager: { getBranch: () => [] }, sendCustomMessage } },
		appliedProjectTrust: false,
	});
	const started = await managed.mentionSubagent({
		clientMessageId: "first",
		target: BUILTIN_AGENTS[1]!.name,
		text: "inspect",
	});
	expect(started).toEqual({ disposition: "started", subagentId: "abc123" });
	expect(manager.start).toHaveBeenCalledWith(expect.objectContaining({ origin: "mention", background: true }));
	expect(sendCustomMessage).toHaveBeenCalledWith(
		expect.objectContaining({
			customType: "argon.subagent_notice",
			display: true,
			details: { subagent: { event: "started", subagentIds: ["abc123"] } },
		}),
		{ triggerTurn: false },
	);
	const params = { clientMessageId: "second", target: "explore", text: "continue" };
	expect(await managed.mentionSubagent(params)).toEqual({ disposition: "steered", subagentId: "abc123" });
	await managed.mentionSubagent(params);
	expect(manager.steer).toHaveBeenCalledOnce();
});
