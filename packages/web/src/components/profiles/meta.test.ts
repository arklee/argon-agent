import { expect, it } from "vitest";
import { draftFields, draftFromConfig, draftFromDefaults, draftToConfig } from "./meta";

it("defaults VM state to persistent for legacy configs and presets", () => {
	for (const mode of ["codex_vm", "ptc"]) {
		expect(draftFromDefaults({ mode }).vmStateMode).toBe("persistent");
		expect(draftFromConfig({ mode, owner: "argon" }).vmStateMode).toBe("persistent");
	}
});

it("preserves VM state choices in save and preset overrides, even across mode switches", () => {
	for (const mode of ["codex_vm", "ptc"]) {
		for (const vmStateMode of ["persistent", "per-call"] as const) {
			const config = { mode, vmStateMode, owner: "argon" as const, presetId: "codex", presetVersion: 1 };
			const draft = draftFromConfig(config);
			expect(draft.vmStateMode).toBe(vmStateMode);
			expect(draftToConfig(draft, undefined)).toMatchObject({ mode, vmStateMode, presetId: "codex", presetVersion: 1 });
			expect(draftFields(draft, undefined)).toMatchObject({ mode, vmStateMode });
			expect(draftFromDefaults({ mode, vmStateMode }).vmStateMode).toBe(vmStateMode);
			expect(draftFields({ ...draft, mode: "classic" }, undefined).vmStateMode).toBe(vmStateMode);
		}
	}
});
