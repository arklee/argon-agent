import { describe, expect, it } from "vitest";
import { buildRulesSection, buildToolsSection, createPresetExtension, ModeRegistry } from "./preset-extension.ts";
import { BUILTIN_PRESETS, CODEX_PREAMBLE_TEXT, DEFAULT_PREAMBLE_TEXT, PI_CLOSING_RULES } from "./presets.ts";
import type { ResolvedAgentConfig } from "./tool-presets.ts";

function setup(config: Omit<ResolvedAgentConfig, "owner">, enabled = true, modes = new ModeRegistry()) {
	const resolved: ResolvedAgentConfig = { owner: "argon", ...config };
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const pi = {
		events: { on() {} },
		on(event: string, fn: (...args: unknown[]) => unknown) {
			handlers.set(event, fn);
		},
	};
	const ext = createPresetExtension({
		isEnabled: () => enabled,
		getPreset: () => resolved,
		modes,
	});
	if (typeof ext === "function") ext(pi as never);
	else ext.factory(pi as never);
	return handlers.get("before_agent_start")!;
}

function makeEvent(overrides?: Partial<Record<string, unknown>>) {
	return {
		type: "before_agent_start",
		prompt: "hi",
		systemPrompt: "",
		systemPromptOptions: {
			customPrompt: undefined as string | undefined,
			selectedTools: ["read", "bash", "edit", "hidden_tool"],
			hiddenTools: ["hidden_tool"],
			toolSnippets: {
				read: "Read file contents",
				bash: "Execute bash commands",
				edit: "Edit files",
				hidden_tool: "Should not appear",
			},
			toolGuidelines: {
				read: ["Use read instead of cat or sed."],
				edit: ["Use edit for targeted changes."],
				hidden_tool: ["Hidden guideline should not appear."],
			},
			promptGuidelines: ["Global guideline."],
			appendSystemPrompt: "",
			sections: {} as Record<string, string>,
			cwd: "/repo",
			contextFiles: [],
			skills: [],
			...overrides,
		},
	};
}

describe("createPresetExtension", () => {
	it("keeps tool guidelines without duplicate closing rules in the Codex preset", () => {
		const preset = BUILTIN_PRESETS.find((p) => p.id === "codex")!;
		const event = makeEvent();
		setup(preset.defaults)(event, {});
		expect(event.systemPromptOptions).toMatchObject({ customPrompt: CODEX_PREAMBLE_TEXT });
		expect(event.systemPromptOptions.sections.rules).toBe(buildRulesSection(event.systemPromptOptions as never, []));
	});

	it("uses default preamble and closing rules when prompt slots are absent", () => {
		const event = makeEvent();
		setup({ mode: "classic" })(event, {});
		expect(event.systemPromptOptions.customPrompt).toBe(DEFAULT_PREAMBLE_TEXT);
		expect(event.systemPromptOptions.sections.rules).toBe(buildRulesSection(event.systemPromptOptions as never));
		expect(event.systemPromptOptions.sections.rules?.split("\n").slice(-2)).toEqual(
			PI_CLOSING_RULES.map((rule) => `- ${rule}`),
		);
	});

	it.each([undefined, "", "  "])("preserves an external preamble when stored preamble is %j", (preamble) => {
		const event = makeEvent({ customPrompt: "SYSTEM.md instructions" });
		setup({ mode: "classic", prompt: { slots: preamble === undefined ? {} : { preamble } } })(event, {});
		expect(event.systemPromptOptions.customPrompt).toBe("SYSTEM.md instructions");
		expect(event.systemPromptOptions.sections.rules).toBeUndefined();
	});

	it("falls back to the default preamble for an explicit empty preamble", () => {
		const event = makeEvent();
		setup({ mode: "classic", prompt: { slots: { preamble: "" } } })(event, {});
		expect(event.systemPromptOptions.customPrompt).toBe(DEFAULT_PREAMBLE_TEXT);
	});

	it.each([
		"- Answer in Chinese\n* Keep it short\n\n",
		"• Answer in Chinese\nUse read instead of cat or sed.\nKeep it short",
	])("replaces closing rules after tool guidelines and deduplicates them (%j)", (rules) => {
		const event = makeEvent();
		setup({ mode: "classic", prompt: { slots: { rules } } })(event, {});
		expect(event.systemPromptOptions.sections.rules).toBe(
			buildRulesSection(event.systemPromptOptions as never, ["Answer in Chinese", "Keep it short"]),
		);
		expect(event.systemPromptOptions.sections.rules?.split("\n").slice(-2)).toEqual([
			"- Answer in Chinese",
			"- Keep it short",
		]);
	});

	it("removes closing rules for an explicit empty rules slot", () => {
		const event = makeEvent();
		setup({ mode: "classic", prompt: { slots: { rules: "" } } })(event, {});
		expect(event.systemPromptOptions.sections.rules).toBe(buildRulesSection(event.systemPromptOptions as never, []));
	});

	it.each([
		["passthrough", true],
		["classic", false],
	] as const)("leaves the event unchanged for mode %s with enabled=%s", (mode, enabled) => {
		const event = makeEvent();
		const original = structuredClone(event);
		setup({ mode, prompt: { slots: { preamble: "Override", rules: "Override", append: "Override" } } }, enabled)(
			event,
			{},
		);
		expect(event).toEqual(original);
	});

	it("accepts a registered rules-only slot and replaces pi's default rules branch", () => {
		const modes = new ModeRegistry();
		const slot = { id: "closing", label: "Closing", target: "rules", defaultText: "- Custom closing rule" };
		modes.register({ id: "rules-only", label: "Rules only", promptSlots: [slot] });
		expect(modes.get("rules-only")?.promptSlots).toEqual([slot]);
		const event = makeEvent();
		setup({ mode: "rules-only" }, true, modes)(event, {});
		expect(event.systemPromptOptions.customPrompt).toBeUndefined();
		expect(event.systemPromptOptions.sections.rules).toBe(
			buildRulesSection(event.systemPromptOptions as never, ["Custom closing rule"]),
		);
	});

	it("preserves tools and rules sections when preamble sets customPrompt", () => {
		const handler = setup({
			mode: "classic",
			prompt: { slots: { preamble: "Custom Argon preamble." } },
		});

		const event = makeEvent();
		const result = handler(event, {});

		expect(result).toBeUndefined();
		expect((event.systemPromptOptions as { customPrompt?: string }).customPrompt).toBe("Custom Argon preamble.");
		expect(event.systemPromptOptions.sections.tools).toContain("- read: Read file contents");
		expect(event.systemPromptOptions.sections.tools).not.toContain("hidden_tool");
		expect(event.systemPromptOptions.sections.rules).toContain("- Use read instead of cat or sed.");
		expect(event.systemPromptOptions.sections.rules).toContain("- Use edit for targeted changes.");
		expect(event.systemPromptOptions.sections.rules).toContain("- Global guideline.");
		expect(event.systemPromptOptions.sections.rules).toContain("- Use bash for file operations like ls, rg, find");
		expect(event.systemPromptOptions.sections.rules).not.toContain("Hidden guideline");
	});

	it("does not overwrite existing tools or rules sections", () => {
		const handler = setup({
			mode: "classic",
			prompt: { slots: { preamble: "Custom Argon preamble." } },
		});

		const event = makeEvent({
			sections: {
				tools: "CUSTOM_TOOLS",
				rules: "CUSTOM_RULES",
			},
		});
		handler(event, {});

		expect(event.systemPromptOptions.sections.tools).toBe("CUSTOM_TOOLS");
		expect(event.systemPromptOptions.sections.rules).toBe("CUSTOM_RULES");
	});

	it("preserves an explicitly empty rules section supplied by an earlier extension", () => {
		const event = makeEvent({ sections: { rules: "" } });
		setup({ mode: "classic" })(event, {});
		expect(event.systemPromptOptions.sections.rules).toBe("");
	});

	it("ignores a legacy prompt.force and leaves the prompt structured", () => {
		const handler = setup({
			mode: "classic",
			prompt: { force: "CWD={{cwd}}" } as ResolvedAgentConfig["prompt"],
		});

		const event = makeEvent();
		const result = handler(event, {});

		expect(result).toBeUndefined();
		expect(event.systemPromptOptions.customPrompt).toBe(DEFAULT_PREAMBLE_TEXT);
	});
});

// pi does not export its default-branch builders; import the module by file URL so drift fails here on upgrade.
describe("tools/rules sections parity with pi", () => {
	it.each([
		["read/bash/edit", ["read", "bash", "edit", "hidden_tool"]],
		["bash only", ["bash"]],
		["bash + grep", ["bash", "grep", "read"]],
		["powershell only", ["powershell"]],
		["bash + powershell", ["bash", "powershell"]],
		["no tools", []],
	])("matches pi's default sections (%s)", async (_label, selectedTools) => {
		const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
		const { buildSystemPromptSections } = (await import(new URL("./core/system-prompt.js", entry).href)) as {
			buildSystemPromptSections: (input: unknown) => Record<string, string>;
		};
		const opts = { ...makeEvent().systemPromptOptions, selectedTools };
		const piSections = buildSystemPromptSections(opts);
		expect(piSections.tools).toBe(`<tools>\n${buildToolsSection(opts as never)}\n</tools>`);
		expect(piSections.rules).toBe(`<rules>\n${buildRulesSection(opts as never)}\n</rules>`);
	});
});
