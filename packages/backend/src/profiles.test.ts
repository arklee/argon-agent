import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import type { InteractionBroker } from "./interactions.ts";
import type { ManagedSession, SessionTarget } from "./managed-session.ts";
import { hasProviderCredentials, OnboardingStore } from "./onboarding.ts";
import { PROFILE_TEMPLATES } from "./profile-templates.ts";
import { SessionRegistry } from "./registry.ts";
import { ArgonSettingsStore } from "./settings.ts";
import { BUILTIN_AGENTS } from "./subagent/agents.ts";
import { PresetStore, sanitizeAgentPreset } from "./tool-presets.ts";

vi.mock("./magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));
const homes: string[] = [];
const registries: SessionRegistry[] = [];
async function home() {
	const path = await mkdtemp(join(tmpdir(), "argon-profiles-"));
	homes.push(path);
	return path;
}
afterEach(async () => {
	for (const registry of registries.splice(0)) await registry.dispose();
	await Promise.all(homes.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

it("copies all four templates, validates modes, generates unique ids, and preserves template provenance", async () => {
	const path = await home();
	const store = new PresetStore(path);
	await store.load();
	for (const template of PROFILE_TEMPLATES) {
		const created = await store.createFromTemplate({ templateId: template.id });
		expect(created).toMatchObject({
			mode: template.defaults.mode,
			label: template.label,
			templateId: template.id,
			templateVersion: template.version,
		});
		expect(created.id).not.toBe("classic");
	}
	const first = await store.createFromTemplate({
		templateId: "codex",
		name: "My Scripts",
		overrides: {
			mode: "codemode_only",
			shellTool: "none",
			editTool: "none",
			features: {},
			prompt: { slots: { preamble: "Custom" } },
		},
	});
	expect(first).toMatchObject({
		id: "my-scripts",
		mode: "codemode_only",
		shellTool: "none",
		editTool: "none",
		prompt: { slots: { preamble: "Custom" } },
	});
	const second = await store.createFromTemplate({ templateId: "standard", id: first.id, name: "My Scripts" });
	expect(second.id).toBe("my-scripts-2");
	expect((await store.createFromTemplate({ templateId: "standard", id: "explicit" })).id).toBe("explicit");
	await expect(
		store.createFromTemplate({ templateId: "standard", overrides: { mode: "passthrough" } }),
	).rejects.toMatchObject({ code: "bad_request" });
	await expect(store.createFromTemplate({ templateId: "missing" })).rejects.toMatchObject({ code: "not_found" });
	await store.save({ id: first.id, name: "Renamed", mode: "classic", templateId: "forged", templateVersion: 99 });
	const reloaded = new PresetStore(path);
	await reloaded.load();
	expect(reloaded.find(first.id)).toMatchObject({
		shellTool: "none",
		editTool: "none",
		templateId: "codex",
		templateVersion: 2,
	});
	await reloaded.save({ id: first.id, name: "Reset", mode: "classic", shellTool: "bash", editTool: "auto" });
	expect(reloaded.find(first.id)?.shellTool).toBe("bash");
	for (const id of ["classic", "codemode", "codemode_only", "passthrough"])
		expect(reloaded.find(id)?.builtin).toBe(true);
	await reloaded.save({ id: "plain", name: "Plain", mode: "classic", templateId: "forged", templateVersion: 1 });
	expect(reloaded.find("plain")?.templateId).toBeUndefined();
});

it("keeps traditional equivalent to standard except for name and mode, and defaults Codex to codemode only", () => {
	expect(PROFILE_TEMPLATES.map((template) => template.id)).toEqual(["standard", "traditional", "codex", "minimal"]);
	const standard = PROFILE_TEMPLATES.find((template) => template.id === "standard")!;
	const traditional = PROFILE_TEMPLATES.find((template) => template.id === "traditional")!;
	expect(standard.defaults.mode).toBe("codemode");
	expect(traditional.defaults).toEqual({ ...standard.defaults, name: "Traditional", mode: "classic" });
	expect(PROFILE_TEMPLATES.find((template) => template.id === "codex")?.defaults.mode).toBe("codemode_only");
});

it("folds core tool include/exclude, with explicit feature choices winning", () => {
	expect(
		sanitizeAgentPreset({
			id: "core",
			name: "Core",
			mode: "classic",
			tools: { include: ["subagent", "update_plan", "ask"], exclude: ["propose_plan", "browser"] },
			features: { ask: false },
		}),
	).toEqual({
		id: "core",
		name: "Core",
		mode: "classic",
		features: { subagents: true, todo: true, ask: false, "plan-mode": false, browser: false },
	});
});

it("sets the global default and applies minimal/core controls to a real session, then restores shells", async () => {
	const path = await home();
	const settings = new ArgonSettingsStore(path);
	await settings.load();
	const registry = await SessionRegistry.create({ argonHome: path, agentDir: join(path, "agent"), settings });
	registries.push(registry);
	const { preset } = await registry.createPresetFromTemplate({
		templateId: "standard",
		overrides: { shellTool: "none", editTool: "none", features: { subagents: false, todo: false, "plan-mode": false } },
		setDefault: true,
	});
	expect(settings.get().defaultToolPreset).toBe(preset.id);
	expect(JSON.parse(await readFile(join(path, "settings.json"), "utf8")).defaultToolPreset).toBe(preset.id);
	expect(registry.listPresets().templates).toHaveLength(4);
	expect(registry.listPresets().features?.find((feature) => feature.id === "subagents")?.category).toBe("core");
	const managed = await registry.create(path);
	const session = (managed as unknown as { session: AgentSession }).session;
	for (const name of ["bash", "powershell", "edit", "write", "apply_patch", "subagent", "update_plan", "propose_plan"])
		expect(session.getActiveToolNames()).not.toContain(name);
	const host = registry as unknown as { load(target: SessionTarget): Promise<ManagedSession> };
	const child = await host.load({
		kind: "subagent",
		config: {
			cwd: path,
			sessionDir: join(path, "agent", "sessions-subagents"),
			parentSessionId: managed.sessionId,
			parentToolPreset: preset.id,
			agent: {
				...BUILTIN_AGENTS[0]!,
				tools: ["read", "edit", "write", "apply_patch", "bash", "powershell", "subagent"],
			},
			task: "Inspect",
			projectTrusted: false,
			permissionMode: "auto",
			policy: { deny: [] },
			systemPromptAppendices: [],
			enableExtensions: true,
			enableMcp: false,
			enableSkills: false,
			parentBroker: (managed as unknown as { broker: InteractionBroker }).broker,
			parentAllowedDomains: new Set(),
		},
	});
	const childSession = (child as unknown as { session: AgentSession }).session;
	for (const name of ["edit", "write", "apply_patch", "bash", "powershell", "subagent"])
		expect(childSession.getActiveToolNames()).not.toContain(name);
	managed.refreshToolSet();
	expect(session.getActiveToolNames()).not.toContain("bash");
	const standard = await registry.createPresetFromTemplate({ templateId: "standard" });
	managed.setToolPreset(registry.presetStore.find(standard.preset.id)!);
	expect(session.getActiveToolNames()).toContain("bash");
	expect(session.getActiveToolNames()).toContain("subagent");
	expect(session.getActiveToolNames()).toContain("edit");
	const minimal = await registry.createPresetFromTemplate({ templateId: "minimal" });
	managed.setToolPreset(registry.presetStore.find(minimal.preset.id)!);
	for (const name of ["bash", "edit", "write", "read"]) expect(session.getActiveToolNames()).toContain(name);
	for (const name of ["subagent", "update_plan", "propose_plan", "ask", "browser"])
		expect(session.getActiveToolNames()).not.toContain(name);
	expect(managed.getAvailableTools().find((tool) => tool.name === "subagent")?.feature).toBe("subagents");
});

it("persists first-run progress, deduplicates concurrent updates, finishes and resets without remigrating", async () => {
	const path = await home();
	const store = new OnboardingStore(path);
	await store.load(async () => false);
	expect(store.get()).toEqual({ state: { version: 0, completedSteps: [], done: false }, currentVersion: 2 });
	await Promise.all([
		store.update({ completeSteps: ["models", "models"] }),
		store.update({ completeSteps: ["profiles", "models"] }),
	]);
	expect((await store.update({ done: true })).state).toEqual({
		version: 2,
		completedSteps: ["models", "profiles"],
		done: true,
	});
	const reloaded = new OnboardingStore(path);
	await reloaded.load(async () => {
		throw new Error("must not migrate twice");
	});
	expect(reloaded.get()).toEqual(store.get());
	expect((await reloaded.update({ reset: true, done: true, completeSteps: ["ignored"] })).state).toEqual({
		version: 0,
		completedSteps: [],
		done: false,
	});
	const reset = new OnboardingStore(path);
	await reset.load(async () => true);
	expect(reset.get().state.done).toBe(false);
});

it.each(["api_key", "oauth"])("recognizes %s credentials for onboarding migration", async (type) => {
	const path = await home();
	const agentDir = join(path, "agent");
	await mkdir(agentDir);
	await writeFile(
		join(agentDir, "auth.json"),
		JSON.stringify({
			provider: type === "api_key" ? { type, key: "test" } : { type, access: "test", refresh: "test" },
		}),
	);
	const store = new OnboardingStore(path);
	await store.load(() => hasProviderCredentials(agentDir));
	expect(store.get().state).toEqual({
		version: 1,
		completedSteps: ["permissions", "extensions", "models", "project"],
		done: false,
	});
});

it.each(["preset", "session"])("migrates existing installs with a saved %s", async (kind) => {
	const path = await home();
	if (kind === "preset") {
		const store = new PresetStore(path);
		await store.save({ id: "existing", name: "Existing", mode: "classic" });
	} else {
		await mkdir(join(path, "agent", "sessions", "project"), { recursive: true });
		await writeFile(join(path, "agent", "sessions", "project", "old.jsonl"), '{"type":"session"}\n');
	}
	const settings = new ArgonSettingsStore(path);
	await settings.load();
	const registry = await SessionRegistry.create({ argonHome: path, agentDir: join(path, "agent"), settings });
	registries.push(registry);
	expect(registry.onboarding.get().state).toEqual({
		version: 1,
		completedSteps: ["permissions", "extensions", "models", "project"],
		done: false,
	});
});

it("upgrades only completed old onboarding states and persists the result", async () => {
	const path = await home();
	const file = join(path, "onboarding.json");
	await writeFile(file, JSON.stringify({ version: 1, completedSteps: ["profiles", "custom"], done: true }));
	const store = new OnboardingStore(path);
	await store.load(async () => false);
	expect(store.get().state).toEqual({
		version: 1,
		completedSteps: ["custom", "permissions", "extensions", "models", "project"],
		done: false,
	});
	expect(JSON.parse(await readFile(file, "utf8"))).toEqual(store.get().state);
	const current = { version: 2, completedSteps: ["profiles"], done: true };
	await writeFile(file, JSON.stringify(current));
	await store.load(async () => false);
	expect(store.get().state).toEqual(current);
});

it("repairs deleted profile references and switches open sessions", async () => {
	const path = await home();
	// This tests reference repair, not the host platform's sandbox availability.
	const settings = new ArgonSettingsStore(path, undefined, { supported: true, mechanism: "seatbelt" });
	await settings.load();
	const registry = await SessionRegistry.create({ argonHome: path, agentDir: join(path, "agent"), settings });
	registries.push(registry);
	const first = (await registry.createPresetFromTemplate({ templateId: "standard", id: "first", setDefault: true }))
		.preset;
	await expect(registry.deletePreset("classic")).rejects.toMatchObject({ code: "bad_request" });
	await expect(registry.deletePreset(first.id)).rejects.toMatchObject({ code: "bad_request" });
	const second = (await registry.createPresetFromTemplate({ templateId: "minimal", id: "second" })).preset;
	const third = (await registry.createPresetFromTemplate({ templateId: "traditional", id: "third" })).preset;
	await settings.updateProject(path, { toolPreset: first.id });
	await settings.updateProject(join(path, "other"), { toolPreset: first.id, permissionMode: "ask" });
	const session = await registry.create(path);
	expect(session.snapshot().state.toolPreset).toBe(first.id);
	const busy = await registry.create(path);
	const internals = busy as unknown as { isIdleForChanges(): boolean; resumePendingChanges(): void };
	const idle = vi.spyOn(internals, "isIdleForChanges").mockReturnValue(false);
	expect(await registry.deletePreset(first.id)).toEqual({ replacement: second.id, switchedSessions: 2 });
	expect(busy.snapshot().state).toMatchObject({ toolPreset: second.id, toolPresetPending: true });
	idle.mockReturnValue(true);
	internals.resumePendingChanges();
	expect(busy.snapshot().state).toMatchObject({ toolPreset: second.id, toolPresetPending: undefined });
	expect(session.snapshot().state.toolPreset).toBe(second.id);
	expect(settings.get().defaultToolPreset).toBe(second.id);
	expect(settings.getProject(path).toolPreset).toBeUndefined();
	expect(settings.getProject(join(path, "other"))).toEqual({ permissionMode: "ask" });
	expect(JSON.parse(await readFile(join(path, "settings.json"), "utf8")).defaultToolPreset).toBe(second.id);
	await settings.updateProject(path, { toolPreset: third.id });
	expect(settings.toolPresetFor(path)).toBe(third.id);
	await settings.updateProject(path, { toolPreset: "missing" });
	expect(settings.toolPresetFor(path)).toBe(second.id);
	expect(registry.presetStore.resolve("missing", "missing").id).toBe(second.id);
});
