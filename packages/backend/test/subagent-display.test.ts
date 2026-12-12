import { expect, it, vi } from "vitest";
import { ManagedSession } from "../src/managed-session.ts";

it("links live Agent tool results to their subagent records", () => {
	const managed = Object.create(ManagedSession.prototype) as ManagedSession;
	const emit = vi.fn();
	Object.assign(managed, {
		toolViews: new Map(),
		pendingToolSources: new Map(),
		state: { tools: { call: { args: { subagent_type: "Explore", description: "Trace flow" } } } },
		emit,
	});
	const translate = (managed as unknown as { translate: (event: unknown) => void }).translate.bind(managed);
	translate({
		type: "tool_execution_end",
		toolCallId: "call",
		toolName: "Agent",
		result: { content: [{ type: "text", text: "launched" }], details: { subagentId: "abc123" } },
		isError: false,
	});
	expect(emit).toHaveBeenCalledWith(
		expect.objectContaining({
			type: "tool_ended",
			display: expect.objectContaining({
				kind: "agent",
				subagentId: "abc123",
				agent: "Explore",
				description: "Trace flow",
			}),
		}),
	);
});
