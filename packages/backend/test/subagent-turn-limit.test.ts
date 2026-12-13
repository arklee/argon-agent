import { expect, it, vi } from "vitest";
import { ManagedSession } from "../src/managed-session.ts";

it("requests wrap-up at the limit and aborts after three more turns", async () => {
	let listener!: (event: { type: string; toolName?: string; args?: unknown; toolCallId?: string }) => void;
	const steer = vi.fn(async () => {});
	const abort = vi.fn(async () => {});
	const session = {
		model: undefined,
		thinkingLevel: "off",
		sessionManager: { getBranch: () => [] },
		messages: [],
		steer,
		abort,
		subscribe: (handler: typeof listener) => {
			listener = handler;
			return () => {};
		},
		prompt: async () => {
			listener({ type: "tool_execution_start", toolName: "bash", toolCallId: "c", args: { command: "npm test" } });
			listener({ type: "tool_execution_end", toolCallId: "c" });
			listener({ type: "turn_end" });
			expect(steer).toHaveBeenCalledTimes(1);
			expect(abort).not.toHaveBeenCalled();
			listener({ type: "turn_end" });
			listener({ type: "turn_end" });
			expect(abort).not.toHaveBeenCalled();
			listener({ type: "turn_end" });
			listener({ type: "agent_settled" });
		},
	};
	const stopAll = vi.fn();
	const managed = Object.create(ManagedSession.prototype) as ManagedSession;
	Object.assign(managed, {
		runtime: { session },
		execSessions: { stopAll },
		state: { sessionId: "child" },
		broker: { cancelAll: vi.fn(), cancelParent: vi.fn() },
	});
	const onActivity = vi.fn();
	const result = await managed.asSubagentHandle().runPrompt("work", { maxTurns: 1, onActivity });
	expect(onActivity).toHaveBeenCalledWith({ toolUses: 1, activity: "bash: npm test" });
	expect(onActivity).toHaveBeenCalledWith({ activity: undefined });
	expect(steer).toHaveBeenCalledWith(
		"You have reached the turn limit. Stop starting new work, wrap up and give your final report now.",
	);
	expect(abort).toHaveBeenCalledOnce();
	expect(stopAll).toHaveBeenCalled();
	expect(result.turnLimitReached).toBe(true);
});
