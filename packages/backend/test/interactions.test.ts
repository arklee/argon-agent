import { describe, expect, it, vi } from "vitest";
import { attributedBroker, InteractionBroker } from "../src/interactions.ts";

function makeBroker() {
	return new InteractionBroker({
		onRequested: vi.fn(),
		onResolved: vi.fn(),
	});
}

describe("InteractionBroker.subscribeWaiting", () => {
	it("tracks waiting transitions per filter without cross-session interference", async () => {
		const broker = makeBroker();
		const childBroker = attributedBroker(broker, { id: "sub-1", handle: "worker" });

		const parentEvents: boolean[] = [];
		const childEvents: boolean[] = [];

		const unsubParent = broker.subscribeWaiting(
			(i) => !i.subagent,
			(waiting) => parentEvents.push(waiting),
		);
		const unsubChild = broker.subscribeWaiting(
			(i) => i.subagent?.id === "sub-1",
			(waiting) => childEvents.push(waiting),
		);

		// Child interaction does not flip parent waiting state.
		const childReq = childBroker.request(
			{ kind: "tool_approval", toolCallId: "c1", toolName: "bash", args: {} },
			{ fallback: { decision: "deny" } },
		);
		expect(parentEvents).toEqual([]);
		expect(childEvents).toEqual([true]);

		// Two overlapping parent interactions: 0 -> 1 -> 2 -> 1 -> 0 emits only [true, false].
		const p1 = broker.request(
			{ kind: "tool_approval", toolCallId: "p1", toolName: "write", args: {} },
			{ fallback: { decision: "deny" } },
		);
		const p2 = broker.request(
			{ kind: "network_access", host: "example.com", toolCallId: "p2" },
			{ fallback: { decision: "deny" } },
		);
		expect(parentEvents).toEqual([true]);

		broker.cancelParent();
		await Promise.all([p1, p2]);
		expect(parentEvents).toEqual([true, false]);
		expect(childEvents).toEqual([true]);

		broker.cancelAll();
		await childReq;
		expect(childEvents).toEqual([true, false]);

		unsubParent();
		unsubChild();
	});
});
