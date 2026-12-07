import { describe, expect, it } from "vitest";
import { buildRulesSection, buildToolsSection, createPresetExtension, ModeRegistry } from "./preset-extension.ts";
import type { ToolPreset } from "./tool-presets.ts";

function setup(preset: ToolPreset) {
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const pi = {
		events: { on() {} },
		on(event: string, fn: (...args: unknown[]) => unknown) {
			handlers.set(event, fn);
		},
	};
	const modes = new ModeRegistry();
	const ext = createPresetExtension({
		isEnabled: () => true,
		getPreset: () => preset,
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
	it("preserves tools and rules sections when preamble sets customPrompt", () => {
		const handler = setup({
			id: "test-classic",
			label: "Test Classic",
			description: "test",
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
			id: "test-classic",
			label: "Test Classic",
			description: "test",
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

	it("returns rendered force prompt when prompt.force is set", () => {
		const handler = setup({
			id: "test-force",
			label: "Test Force",
			description: "test",
			mode: "classic",
			prompt: { force: "CWD={{cwd}} MODEL={{model}}" },
		});

		const event = makeEvent();
		const result = handler(event, { model: { provider: "deepseek", id: "deepseek-chat" } }) as
			| { systemPrompt?: string }
			| undefined;

		expect(result?.systemPrompt).toBe("CWD=/repo MODEL=deepseek/deepseek-chat");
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
