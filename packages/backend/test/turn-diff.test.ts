import { mkdtemp, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TurnDiff } from "@argon/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installTurnDiffHook, TurnDiffTracker } from "../src/turn-diff.ts";

let cwd: string;
let emitted: TurnDiff[];
let saved: TurnDiff[];
let tracker: TurnDiffTracker;
beforeEach(async () => {
	cwd = await mkdtemp(join(tmpdir(), "argon-turn-diff-"));
	emitted = [];
	saved = [];
	tracker = new TurnDiffTracker(
		(diff) => emitted.push(diff),
		(diff) => saved.push(diff),
	);
});
afterEach(async () => {
	await rm(cwd, { recursive: true, force: true });
});
async function edit(id: string, path: string, content: string) {
	await tracker.before(id, "write", { path }, cwd);
	await writeFile(join(cwd, path), content);
	await tracker.after(id);
}
describe("turn diffs", () => {
	it("compares the first baseline with the last edit, including reverts", async () => {
		await writeFile(join(cwd, "a"), "original\n");
		await edit("1", "a", "intermediate\n");
		await edit("2", "a", "final\n");
		expect(emitted.at(-1)?.toolCallIds).toEqual(["1", "2"]);
		expect(emitted.at(-1)?.files[0]?.diff).toContain("original");
		expect(emitted.at(-1)?.files[0]?.diff).not.toContain("intermediate");
		await edit("3", "a", "original\n");
		expect(emitted.at(-1)).toEqual({ id: "1", toolCallIds: ["1", "2", "3"], files: [] });
		tracker.close();
		expect(saved).toEqual([emitted.at(-1)]);
		await edit("4", "a", "new\n");
		expect(emitted.at(-1)?.id).toBe("4");
	});
	it("handles additions, deletions, and moves", async () => {
		await edit("add", "new", "added\n");
		await writeFile(join(cwd, "old"), "moved\n");
		const patch = "*** Begin Patch\n*** Update File: old\n*** Move to: moved\n@@\n-moved\n+moved\n*** End Patch";
		await tracker.before("move", "apply_patch", { input: patch }, cwd);
		await rename(join(cwd, "old"), join(cwd, "moved"));
		await tracker.after("move");
		await tracker.before("delete", "write", { path: "new" }, cwd);
		await unlink(join(cwd, "new"));
		await tracker.after("delete");
		expect(emitted.at(-1)?.files.map((f) => f.path)).toEqual(["old", "moved"]);
		expect(emitted.at(-1)?.files.every((f) => typeof f.diff === "string")).toBe(true);
	});
	it("keeps binary and oversize files as unavailable", async () => {
		await writeFile(join(cwd, "binary"), Buffer.from([0, 1]));
		await edit("a", "binary", "text");
		await writeFile(join(cwd, "large"), Buffer.alloc(2 * 1024 * 1024 + 1, 65));
		await edit("b", "large", "text");
		expect(emitted.at(-1)?.files).toEqual([{ path: "binary" }, { path: "large" }]);
	});
});

it("does not capture a denied call, and reads only after approval", async () => {
	const path = join(cwd, "a");
	await writeFile(path, "old");
	let blocked = true;
	const session = {
		_beforeToolCall: async (_context: { toolCall: { id: string; name: string }; args: unknown }) => {
			await writeFile(path, "at approval");
			return blocked ? { block: true } : undefined;
		},
	};
	installTurnDiffHook(session, tracker, () => cwd);
	const context = { toolCall: { id: "denied", name: "write" }, args: { path: "a" } };
	await session._beforeToolCall(context);
	tracker.close();
	expect(saved).toEqual([]);
	blocked = false;
	await session._beforeToolCall({ ...context, toolCall: { ...context.toolCall, id: "allowed" } });
	await writeFile(path, "after");
	await tracker.after("allowed");
	expect(emitted.at(-1)?.files[0]?.diff).toContain("at approval");
	expect(emitted.at(-1)?.toolCallIds).toEqual(["allowed"]);
});
