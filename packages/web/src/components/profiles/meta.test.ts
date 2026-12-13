import { expect, it } from "vitest";
import { draftFields, draftFromConfig, draftFromDefaults, draftToConfig, shellOptions } from "./meta";

it("offers paired execution only when supported and preserves unavailable choices", () => {
	expect(shellOptions("bash", false, "None").map((o) => o.value)).toEqual(["bash", "none"]);
	expect(shellOptions("bash", true, "None")).toContainEqual({ value: "exec_command", label: "exec_command" });
	for (const shellTool of ["exec_command", "future_shell"]) {
		const draft = draftFromConfig({ mode: "classic", owner: "argon", shellTool, tools: { include: ["view_image"] } });
		expect(shellOptions(draft.shellTool, false, "None")).toContainEqual({
			value: shellTool,
			label: shellTool,
			disabled: true,
		});
		expect(draftToConfig(draft, undefined)).toMatchObject({ shellTool, tools: { include: ["view_image"] } });
	}
});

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

it("saves only slots that differ from their default, keeping a cleared default as empty", () => {
	const mode = {
		id: "classic",
		label: "Classic",
		description: "",
		promptSlots: [
			{ id: "preamble", label: "System prompt", target: "customPrompt" as const, defaultText: "Default opener" },
			{ id: "rules", label: "General rules", target: "rules" as const, defaultText: "- Be concise" },
			{ id: "append", label: "Additional instructions", target: "append" as const },
		],
	};
	const draft = draftFromDefaults({ mode: "classic" });
	const slotsOf = (slots: Record<string, string>) => draftFields({ ...draft, slots }, mode).prompt?.slots;
	expect(slotsOf({ preamble: " Default opener\n", rules: "- Be concise", append: "" })).toBeUndefined();
	expect(slotsOf({ rules: "  " })).toEqual({ rules: "" });
	expect(slotsOf({ rules: "- Answer in Chinese", append: "Extra" })).toEqual({
		rules: "- Answer in Chinese",
		append: "Extra",
	});
});
