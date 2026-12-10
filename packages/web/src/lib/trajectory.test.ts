import type { TrajectoryRequest, TrajectorySnapshot, TrajectoryTurn } from "@argon/shared";
import { describe, expect, it } from "vitest";
import {
	cacheHitPercent,
	entryRows,
	findElement,
	inputTokens,
	mergeTail,
	modelChanged,
	rowId,
	timeToFirstToken,
	visibleRecords,
} from "./trajectory";

const usage = { input: 100, output: 20, cacheRead: 300, cacheWrite: 0, totalTokens: 420, costTotal: 0 };

function request(entryId: string, extra: Partial<TrajectoryRequest> = {}): TrajectoryRequest {
	return {
		type: "request",
		entryId,
		index: 1,
		startedAt: 0,
		records: [
			{ kind: "thinking", id: `${entryId}:0`, entryId, blockIndex: 0, preview: "hmm", chars: 3 },
			{
				kind: "tool",
				id: `call-${entryId}`,
				entryId,
				blockIndex: 1,
				name: "read",
				argsPreview: "a.ts",
				status: "ok",
				resultEntryId: `res-${entryId}`,
				fork: {
					atEntryId: `res-${entryId}`,
					branches: [{ leafId: "leaf-x", firstEntryId: "x", preview: "other", turnCount: 1, updatedAt: 0 }],
				},
			},
		],
		...extra,
	};
}

function turn(id: string, index: number, requests: TrajectoryRequest[]): TrajectoryTurn {
	return {
		type: "turn",
		id,
		index,
		opener: { kind: "user", entryId: id, preview: `turn ${index}` },
		startedAt: 0,
		requestCount: requests.length,
		toolCallCount: 1,
		errorCount: 0,
		children: requests,
	};
}

function snapshot(items: TrajectorySnapshot["items"], extra: Partial<TrajectorySnapshot> = {}): TrajectorySnapshot {
	return {
		sessionId: "s",
		leafId: null,
		isActiveBranch: true,
		running: false,
		items,
		totals: { turns: items.length, requests: 0, toolCalls: 0, errors: 0, activeMs: 0 },
		branchCount: 1,
		...extra,
	};
}

describe("trajectory helpers", () => {
	const t1 = turn("u1", 1, [request("a1")]);
	const t2 = turn("u2", 2, [request("a2")]);

	it("finds turns, requests, records and fork branches by row id", () => {
		const items = [t1, t2];
		expect(findElement(items, rowId.turn(t2))).toMatchObject({ kind: "turn", turn: t2 });
		expect(findElement(items, "req:a1")).toMatchObject({ kind: "request", request: { entryId: "a1" } });
		expect(findElement(items, "rec:call-a2")).toMatchObject({ kind: "record", turn: t2 });
		expect(findElement(items, "br:res-a1:leaf-x")).toMatchObject({ kind: "branch", branch: { leafId: "leaf-x" } });
		expect(findElement(items, "rec:missing")).toBeUndefined();
	});

	it("maps entries to their rows and turns, tool results included", () => {
		const rows = entryRows([t1, t2]);
		expect(rows.get("u2")).toEqual({ rowId: "turn:u2", turnId: "u2" });
		expect(rows.get("a1")).toEqual({ rowId: "req:a1", turnId: "u1" });
		expect(rows.get("res-a2")).toEqual({ rowId: "rec:call-a2", turnId: "u2" });
	});

	it("merges a tail refresh over the matching items", () => {
		const t2b = turn("u2", 2, [request("a2"), request("a3")]);
		const t3 = turn("u3", 3, []);
		const merged = mergeTail(snapshot([t1, t2]), snapshot([t2b, t3], { partial: true, running: true }));
		expect(merged?.items.map((i) => (i.type === "turn" ? i.id : ""))).toEqual(["u1", "u2", "u3"]);
		expect(merged?.items[1]).toBe(t2b);
		expect(merged?.partial).toBe(false);
		expect(merged?.running).toBe(true);
	});

	it("gives up merging when the tail does not overlap", () => {
		expect(mergeTail(snapshot([t1]), snapshot([turn("u9", 9, [])]))).toBeUndefined();
		expect(mergeTail(snapshot([t1]), snapshot([]))).toBeUndefined();
	});

	it("computes prompt tokens, cache hits and time to first token", () => {
		expect(inputTokens(usage)).toBe(400);
		expect(cacheHitPercent(usage)).toBe(75);
		expect(inputTokens({ ...usage, input: 0, cacheRead: 0 })).toBeUndefined();
		expect(timeToFirstToken({ durationMs: 3000, generationMs: 1800 })).toBe(1200);
		expect(timeToFirstToken({ durationMs: 3000 })).toBeUndefined();
	});

	it("hides thinking records when asked", () => {
		const records = request("a1").records;
		expect(visibleRecords(records, { thinking: false }).map((r) => r.kind)).toEqual(["tool"]);
		expect(visibleRecords(records, { thinking: true })).toHaveLength(2);
	});

	it("shows the model only when it changes", () => {
		expect(modelChanged(undefined, request("a", { model: "x/m1" }))).toBe(true);
		expect(modelChanged(request("a", { model: "x/m1" }), request("b", { model: "x/m1" }))).toBe(false);
		expect(modelChanged(request("a", { model: "x/m1" }), request("b", { model: "x/m2" }))).toBe(true);
	});
});
