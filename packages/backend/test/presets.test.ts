import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BeforeAgentStartEvent, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { activeToolNames } from "../src/model-family.ts";
import {
	buildRulesSection,
	createPresetExtension,
	ModeRegistry,
	renderForcePromptTemplate,
} from "../src/preset-extension.ts";
import { DEEPSEEK_PREAMBLE_TEXT } from "../src/presets.ts";
import { AgentConfigStore } from "../src/tool-presets.ts";

describe("AgentConfigStore", () => {
	const dirs: string[] = [];
	const makeDir = async () => {
		const dir = await mkdtemp(join(tmpdir(), "argon-presets-"));
		dirs.push(dir);
		return dir;
	};

	afterEach(async () => {
		while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
	});

	it("starts with standard preset defaults and persists saved config", async () => {
		const home = await makeDir();
		const store = new AgentConfigStore(home);
		await store.load();
		expect(store.get().presetId).toBe("standard");
		expect(store.get().mode).toBe("codemode");

		const saved = await store.save({
			mode: "classic",
			prompt: { slots: { preamble: "You are a concise coder." } },
			tools: { include: ["apply_patch"], exclude: ["edit", "write"] },
		});
		expect(saved.mode).toBe("classic");
		expect(saved.owner).toBe("argon");

		const reloaded = new AgentConfigStore(home);
		await reloaded.load();
		expect(reloaded.get().tools).toBeUndefined();
		expect(reloaded.get().editTool).toBe("apply_patch");
	});

	it("defaults the codex preset to a fresh Codex VM per call", async () => {
		const store = new AgentConfigStore(await makeDir());
		expect(await store.applyPreset({ presetId: "codex" })).toMatchObject({
			mode: "codex_vm",
			vmStateMode: "per-call",
		});
	});

	it("allows unrestricted presets to override their default mode", async () => {
		const store = new AgentConfigStore(await makeDir());
		expect(await store.applyPreset({ presetId: "standard", overrides: { mode: "classic" } })).toMatchObject({
			mode: "classic",
		});
	});

	it("applies and persists the deepseek preset with grep and find", async () => {
		const home = await makeDir();
		const store = new AgentConfigStore(home);
		await store.load();

		const applied = await store.applyPreset({ presetId: "deepseek" });
		expect(applied.presetId).toBe("deepseek");
		expect(applied.mode).toBe("ptc");
		expect(applied.editTool).toBe("edit");
		expect(applied.shellTool).toBe("bash");
		expect(applied.tools?.include).toEqual(["grep", "find"]);
		expect(applied.prompt?.slots?.preamble).toBe(DEEPSEEK_PREAMBLE_TEXT);

		const reloaded = new AgentConfigStore(home);
		await reloaded.load();
		expect(reloaded.get().presetId).toBe("deepseek");
		expect(reloaded.get().mode).toBe("ptc");
		expect(reloaded.get().tools?.include).toEqual(["grep", "find"]);
		expect(reloaded.get().prompt?.slots?.preamble).toBe(DEEPSEEK_PREAMBLE_TEXT);

		// Other supported modes remain selectable.
		const classic = await store.applyPreset({ presetId: "deepseek", overrides: { mode: "classic" } });
		expect(classic).toMatchObject({ presetId: "deepseek", mode: "classic" });
		await expect(store.applyPreset({ presetId: "deepseek", overrides: { mode: "passthrough" } })).rejects.toThrow(
			"Mode passthrough is not allowed for preset deepseek",
		);
	});
});

describe("ModeRegistry & preset extension", () => {
	it("registers custom modes via argon:mode:register and applies prompt slots", () => {
		const modes = new ModeRegistry();
		modes.register({
			id: "notebook",
			label: "TS Notebook",
			description: "Persistent notebook",
			requiredTools: ["notebook"],
			promptSlots: [
				{ id: "persona", label: "Persona", target: "customPrompt" },
				{ id: "extra", label: "Extra", target: { section: "notebook_extra" } },
			],
		});
		// Built-ins cannot be overwritten
		modes.register({ id: "classic", label: "Hijacked", promptSlots: [] });
		expect(modes.get("classic")?.builtin).toBe(true);
		expect(modes.get("notebook")?.requiredTools).toEqual(["notebook"]);

		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const eventBus = new Map<string, (...args: unknown[]) => void>();
		const ext = createPresetExtension({
			isEnabled: () => true,
			getPreset: () => ({
				owner: "argon",
				mode: "notebook",
				prompt: { slots: { persona: "Custom persona", extra: "Extra section body" } },
			}),
			modes,
		});
		const fakeApi = {
			events: { on: (name: string, fn: (...args: unknown[]) => void) => eventBus.set(name, fn) },
			on: (name: string, fn: (...args: unknown[]) => unknown) => handlers.set(name, fn),
		} as never;
		if (typeof ext === "function") ext(fakeApi);
		else ext.factory(fakeApi);

		const event = {
			type: "before_agent_start",
			systemPrompt: "",
			systemPromptOptions: {
				cwd: "/repo",
				selectedTools: ["read", "notebook"],
				hiddenTools: [],
				toolSnippets: { read: "Read files" },
				toolGuidelines: {},
				promptGuidelines: [],
				appendSystemPrompt: "",
				sections: {},
				contextFiles: [],
				skills: [],
			},
		} as unknown as BeforeAgentStartEvent;

		const result = handlers.get("before_agent_start")?.(event, { model: { provider: "openai", id: "gpt-5" } });
		expect(result).toBeUndefined();
		expect(event.systemPromptOptions.customPrompt).toBe("Custom persona");
		expect(event.systemPromptOptions.sections.notebook_extra).toBe("Extra section body");
	});

	it("renders forceSystemPrompt template variables", () => {
		const event = {
			type: "before_agent_start",
			systemPrompt: "",
			systemPromptOptions: {
				cwd: "/workspace/app",
				selectedTools: ["read", "bash"],
				hiddenTools: ["bash"],
				toolSnippets: { read: "Read file" },
				toolGuidelines: {},
				promptGuidelines: [],
				appendSystemPrompt: "",
				sections: {},
				contextFiles: [{ path: "AGENTS.md", content: "Follow rules" }],
				skills: [{ name: "deploy", description: "Deploy app" }],
			},
		} as unknown as BeforeAgentStartEvent;
		const ctx = { model: { provider: "anthropic", id: "claude-opus" } } as unknown as ExtensionContext;

		const rendered = renderForcePromptTemplate("CWD={{cwd}} MODEL={{model}}\n{{tools}}\n{{skills}}", event, ctx);
		expect(rendered).toContain("CWD=/workspace/app MODEL=anthropic/claude-opus");
		expect(rendered).toContain("- read: Read file");
		expect(rendered).not.toContain("bash");
		expect(rendered).toContain("- deploy: Deploy app");
	});
});

describe("activeToolNames with custom presets", () => {
	const registered = ["read", "edit", "write", "bash", "apply_patch", "codemode", "browser"];

	it("applies include/exclude and restores previous preset overrides on switch", () => {
		const first = activeToolNames(["read", "edit", "write", "bash", "browser"], {
			codemode: false,
			registered,
			include: ["apply_patch"],
			exclude: ["edit", "write"],
		});
		expect(first).toEqual(["read", "bash", "browser", "apply_patch"]);

		const second = activeToolNames(first, {
			codemode: false,
			registered,
			previousAdded: ["apply_patch"],
			previousRemoved: ["edit", "write"],
		});
		expect(second).toEqual(["read", "bash", "browser", "edit", "write"]);
	});

	it("activates grep and find when included and removes them on preset switch", () => {
		const withSearch = [...registered, "grep", "find"];
		const first = activeToolNames(["read", "edit", "write", "bash"], {
			codemode: false,
			registered: withSearch,
			include: ["grep", "find"],
		});
		expect(first).toEqual(["read", "edit", "write", "bash", "grep", "find"]);

		const second = activeToolNames(first, {
			codemode: false,
			registered: withSearch,
			previousAdded: ["grep", "find"],
		});
		expect(second).toEqual(["read", "edit", "write", "bash"]);
	});

	it("omits the bash file-operations fallback rule when grep and find are active", () => {
		const rules = buildRulesSection({
			cwd: "/repo",
			selectedTools: ["read", "edit", "write", "bash", "grep", "find"],
			hiddenTools: [],
			toolSnippets: {},
			toolGuidelines: {},
			promptGuidelines: [],
			appendSystemPrompt: "",
			sections: {},
			contextFiles: [],
			skills: [],
		} as unknown as BeforeAgentStartEvent["systemPromptOptions"]);
		expect(rules).not.toContain("Use bash for file operations like ls, rg, find");
	});
});
