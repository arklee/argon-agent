import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BeforeAgentStartEvent, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { activeToolNames } from "../src/model-family.ts";
import { createPresetExtension, ModeRegistry, renderForcePromptTemplate } from "../src/preset-extension.ts";
import { PresetStore } from "../src/tool-presets.ts";

describe("PresetStore", () => {
	const dirs: string[] = [];
	const makeDir = async () => {
		const dir = await mkdtemp(join(tmpdir(), "argon-presets-"));
		dirs.push(dir);
		return dir;
	};

	afterEach(async () => {
		while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true });
	});

	it("lists built-in presets, persists user presets, and protects built-ins", async () => {
		const home = await makeDir();
		const store = new PresetStore(home);
		await store.load();
		expect(store.list().map((p) => p.id)).toEqual(["classic", "codemode", "codemode_only", "passthrough"]);

		const saved = await store.save({
			id: "gpt-patch",
			name: "GPT Patch",
			description: "Uses apply_patch",
			mode: "classic",
			prompt: { slots: { preamble: "You are a concise coder." } },
			tools: { include: ["apply_patch"], exclude: ["edit", "write"] },
			match: { providers: ["openai"], models: ["gpt-5*"] },
		});
		expect(saved.id).toBe("gpt-patch");
		expect(saved.builtin).toBe(false);

		const reloaded = new PresetStore(home);
		await reloaded.load();
		expect(reloaded.find("gpt-patch")?.tools).toBeUndefined();
		expect(reloaded.find("gpt-patch")?.editTool).toBe("apply_patch");
		expect(reloaded.matchForModel("openai", "gpt-5.2")?.id).toBe("gpt-patch");
		expect(reloaded.matchForModel("anthropic", "claude-sonnet")?.id).toBeUndefined();

		await expect(reloaded.save({ id: "classic", name: "Hack", mode: "classic" })).rejects.toThrow(/Built-in preset/);
		await expect(reloaded.delete("classic")).rejects.toThrow(/Built-in preset/);

		await expect(reloaded.delete("gpt-patch")).rejects.toThrow(/last profile/);
		await reloaded.save({ id: "other", name: "Other", mode: "classic" });
		await reloaded.delete("gpt-patch");
		expect(reloaded.find("gpt-patch")).toBeUndefined();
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
				id: "nb",
				label: "NB",
				description: "",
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
});
