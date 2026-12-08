import { describe, expect, it } from "vitest";
import { createFailureLoopTracker } from "./turn-recovery.ts";

describe("createFailureLoopTracker", () => {
	it("injects redirect hint on 3rd consecutive failure and resets on success", () => {
		const tracker = createFailureLoopTracker(3);
		expect(tracker.record("edit", { path: "a.ts" }, true)).toBeUndefined();
		expect(tracker.record("edit", { path: "a.ts" }, true)).toBeUndefined();
		const hint = tracker.record("edit", { path: "a.ts" }, true);
		expect(hint).toContain("failed 3 times in a row");

		expect(tracker.record("edit", { path: "a.ts" }, false)).toBeUndefined();
		expect(tracker.record("edit", { path: "a.ts" }, true)).toBeUndefined();
	});

	it("tracks different files independently and supports reset", () => {
		const tracker = createFailureLoopTracker(2);
		expect(tracker.record("edit", { path: "a.ts" }, true)).toBeUndefined();
		expect(tracker.record("edit", { path: "b.ts" }, true)).toBeUndefined();
		expect(tracker.record("edit", { path: "a.ts" }, true)).toContain("failed 2 times");

		tracker.reset();
		expect(tracker.record("edit", { path: "b.ts" }, true)).toBeUndefined();
	});
});

it("distinguishes shell commands and gives file advice only for file edits", () => {
	const tracker = createFailureLoopTracker(2);
	tracker.record("bash", { command: "npm test" }, true, "/repo");
	expect(tracker.record("bash", { command: "npm run lint" }, true, "/repo")).toBeUndefined();
	const hint = tracker.record("bash", { command: "npm   test" }, true, "/repo");
	expect(hint).toContain("same `bash` call");
	expect(hint).not.toContain("Re-read");
	tracker.record("edit", { path: "/repo/a" }, true, "/repo");
	expect(tracker.record("edit", { path: "a" }, true, "/repo")).toContain("Re-read");
});
