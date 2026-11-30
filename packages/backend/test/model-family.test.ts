import { expect, it } from "vitest";
import { activeToolNames } from "../src/model-family.ts";

const registered = ["read", "edit", "write", "apply_patch", "codemode", "custom"];
it("switches patch tools independently of codemode", () => {
	expect(activeToolNames(["read", "edit", "write", "custom"], { codemode: true, patchMode: true, registered })).toEqual(
		["read", "custom", "codemode", "apply_patch"],
	);
});
it("restores only the edit tools removed by this reconciliation", () => {
	expect(
		activeToolNames(["read", "apply_patch", "codemode"], {
			codemode: false,
			patchMode: false,
			registered,
			removed: ["edit"],
		}),
	).toEqual(["read", "edit"]);
	expect(activeToolNames(["read"], { codemode: false, patchMode: false, registered })).toEqual(["read"]);
});
it("does not hide edits when apply_patch is disabled or resurrect unregistered tools", () => {
	expect(
		activeToolNames(["read", "write"], {
			codemode: false,
			patchMode: true,
			registered: ["read", "write"],
			removed: ["edit"],
		}),
	).toEqual(["read", "write"]);
});
