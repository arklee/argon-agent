import type { SubagentRecord } from "@argon/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SubagentOutbox } from "./outbox.ts";

const record = (id: string): SubagentRecord => ({
	id,
	handle: id,
	agent: "Explore",
	description: "test",
	prompt: "test",
	origin: "tool",
	mode: "background",
	status: "completed",
	round: 1,
	inheritContext: false,
	createdAt: 0,
});
afterEach(() => vi.useRealTimers());
describe("SubagentOutbox", () => {
	it("batches busy completions at turn end", () => {
		const sendNotice = vi.fn();
		const box = new SubagentOutbox({ isRunning: () => true, lastRunOutcome: () => undefined, sendNotice }, () => {});
		box.enqueue(record("one"), "first");
		box.enqueue(record("two"), "second");
		box.onTurnEnd();
		box.onTurnEnd();
		expect(sendNotice).toHaveBeenCalledOnce();
		expect(sendNotice.mock.calls[0]?.[1].subagent.subagentIds).toEqual(["one", "two"]);
		expect(sendNotice.mock.calls[0]?.[2]).toEqual({ deliverAs: "steer", triggerTurn: true });
	});
	it("batches idle completions and withdraws read results", () => {
		vi.useFakeTimers();
		const sendNotice = vi.fn();
		const box = new SubagentOutbox({ isRunning: () => false, lastRunOutcome: () => undefined, sendNotice }, () => {});
		const one = record("one");
		box.enqueue(one, "first");
		box.enqueue(record("two"), "second");
		box.read("one");
		vi.advanceTimersByTime(200);
		expect(one.delivery).toBe("read");
		expect(sendNotice).toHaveBeenCalledOnce();
		expect(sendNotice.mock.calls[0]?.[1].subagent.subagentIds).toEqual(["two"]);
		expect(sendNotice.mock.calls[0]?.[2].triggerTurn).toBe(true);
	});
	it.each(["aborted", "error"] as const)("holds results after %s and delivers on demand", (outcome) => {
		vi.useFakeTimers();
		const sendNotice = vi.fn();
		const clearHeldNotices = vi.fn();
		const box = new SubagentOutbox(
			{ isRunning: () => false, lastRunOutcome: () => outcome, clearHeldNotices, sendNotice },
			() => {},
		);
		const item = record("one");
		box.enqueue(item, "report with <T> && </report>");
		vi.advanceTimersByTime(200);
		expect(item.delivery).toBe("held");
		expect(sendNotice.mock.calls[0]?.[0]).toContain("<report>report with <T> && &lt;/report></report>");
		expect(sendNotice.mock.calls[0]?.[2]).toEqual({ deliverAs: "nextTurn", triggerTurn: false });
		expect(box.deliverHeld()).toBe(1);
		expect(clearHeldNotices).toHaveBeenCalledTimes(2);
		expect(sendNotice.mock.calls[1]?.[0]).toContain("<report>report with <T> && &lt;/report></report>");
		expect(sendNotice.mock.calls[1]?.[2]).toEqual({ deliverAs: "steer", triggerTurn: true });
		expect(item.delivery).toBe("delivered");
	});
	it("withdraws a held result when read and re-queues remaining held items", () => {
		vi.useFakeTimers();
		const sendNotice = vi.fn();
		const clearHeldNotices = vi.fn();
		const box = new SubagentOutbox(
			{ isRunning: () => false, lastRunOutcome: () => "aborted", clearHeldNotices, sendNotice },
			() => {},
		);
		const one = record("one");
		const two = record("two");
		box.enqueue(one, "first");
		box.enqueue(two, "second");
		vi.advanceTimersByTime(200);
		expect(one.delivery).toBe("held");
		expect(two.delivery).toBe("held");
		box.read("one");
		expect(one.delivery).toBe("read");
		expect(clearHeldNotices).toHaveBeenCalledTimes(2);
		expect(sendNotice).toHaveBeenCalledTimes(2);
		expect(sendNotice.mock.calls[1]?.[1].subagent).toEqual({
			event: "results",
			subagentIds: ["two"],
			held: true,
		});
		expect(sendNotice.mock.calls[1]?.[2]).toEqual({ deliverAs: "nextTurn", triggerTurn: false });
	});
	it("skips flushing on aborted/error turn_end and coalesces separate held arrivals", () => {
		vi.useFakeTimers();
		let running = true;
		let outcome: "aborted" | undefined;
		const sendNotice = vi.fn();
		const clearHeldNotices = vi.fn();
		const box = new SubagentOutbox(
			{ isRunning: () => running, lastRunOutcome: () => outcome, clearHeldNotices, sendNotice },
			() => {},
		);
		const one = record("one");
		box.enqueue(one, "first");
		box.onTurnEnd("aborted");
		expect(sendNotice).not.toHaveBeenCalled();

		running = false;
		outcome = "aborted";
		box.onSettled();
		vi.advanceTimersByTime(200);
		expect(one.delivery).toBe("held");
		expect(sendNotice).toHaveBeenCalledTimes(1);

		const two = record("two");
		box.enqueue(two, "second");
		vi.advanceTimersByTime(200);
		expect(two.delivery).toBe("held");
		expect(clearHeldNotices).toHaveBeenCalledTimes(2);
		expect(sendNotice).toHaveBeenCalledTimes(2);
		expect(sendNotice.mock.calls[1]?.[1].subagent).toEqual({
			event: "results",
			subagentIds: ["one", "two"],
			held: true,
		});
	});
});

it("restores pending and held reports without starting a parent turn", () => {
	const sendNotice = vi.fn();
	const update = vi.fn();
	const box = new SubagentOutbox({ isRunning: () => true, lastRunOutcome: () => undefined, sendNotice }, update);
	const a = record("one");
	a.delivery = "pending";
	const b = record("two");
	b.delivery = "held";
	box.restore([
		{ record: a, report: "first report", commands: 1 },
		{ record: b, report: "second report", commands: 0 },
	]);
	expect(sendNotice).toHaveBeenCalledOnce();
	expect(sendNotice.mock.calls[0]?.[0]).toContain("first report");
	expect(sendNotice.mock.calls[0]?.[0]).toContain("second report");
	expect(sendNotice.mock.calls[0]?.[2]).toEqual({ deliverAs: "nextTurn", triggerTurn: false });
	expect(a.delivery).toBe("held");
	expect(b.delivery).toBe("held");
});
