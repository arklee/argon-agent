import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import type { ExecSessionManager } from "./exec-session-manager.ts";
import type { InteractionBroker } from "./interactions.ts";
import type { ManagedSession, SessionTarget } from "./managed-session.ts";
import { hasProviderCredentials, OnboardingStore } from "./onboarding.ts";
import { BUILTIN_PRESETS } from "./presets.ts";
import { SessionRegistry } from "./registry.ts";
import { ArgonSettingsStore } from "./settings.ts";
import { BUILTIN_AGENTS } from "./subagent/agents.ts";
import { AgentConfigStore, sanitizeAgentConfig } from "./tool-presets.ts";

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

it("applies the built-in presets, validates modes, and preserves preset provenance", async () => {
	const path = await home();
	const store = new AgentConfigStore(path);
	await store.load();
	expect(store.get()).toMatchObject({
		mode: "codemode",
		presetId: "standard",
		presetVersion: 2,
	});

	for (const preset of BUILTIN_PRESETS) {
		const applied = await store.applyPreset({ presetId: preset.id });
		expect(applied).toMatchObject({
			mode: preset.defaults.mode,
			presetId: preset.id,
			presetVersion: preset.version,
		});
	}

	const customized = await store.applyPreset({
		presetId: "codex",
		overrides: {
			mode: "codemode_only",
			shellTool: "none",
			editTool: "none",
			features: {},
			prompt: { slots: { preamble: "Custom" } },
		},
	});
	expect(customized).toMatchObject({
		mode: "codemode_only",
		shellTool: "none",
		editTool: "none",
		presetId: "codex",
		presetVersion: 7,
		prompt: { slots: { preamble: "Custom" } },
	});
	await expect(store.applyPreset({ presetId: "codex", overrides: { mode: "classic" } })).rejects.toMatchObject({
		code: "bad_request",
	});
	await expect(store.applyPreset({ presetId: "standard", overrides: { mode: "nope" } })).rejects.toMatchObject({
		code: "bad_request",
	});
	await expect(store.applyPreset({ presetId: "missing" })).rejects.toMatchObject({ code: "not_found" });

	await store.save({ mode: "classic" });
	const reloaded = new AgentConfigStore(path);
	await reloaded.load();
	expect(reloaded.get()).toMatchObject({
		mode: "classic",
		presetId: "codex",
		presetVersion: 7,
	});
	expect(reloaded.get().shellTool).toBeUndefined();
	await reloaded.save({ mode: "classic", shellTool: "bash", editTool: "auto" });
	expect(reloaded.get().shellTool).toBe("bash");
	expect(reloaded.get().editTool).toBe("auto");
});

it("migrates legacy presets.json + defaultToolPreset into agent-config.json", async () => {
	const path = await home();
	await writeFile(
		join(path, "presets.json"),
		JSON.stringify({
			presets: [
				{ id: "first", name: "First", mode: "classic" },
				{
					id: "chosen",
					name: "Chosen",
					mode: "codemode_only",
					templateId: "codex",
					templateVersion: 2,
					editTool: "apply_patch",
				},
			],
		}),
	);
	const store = new AgentConfigStore(path);
	await store.load("chosen");
	expect(store.hasStoredConfig()).toBe(true);
	expect(store.get()).toMatchObject({
		mode: "codemode_only",
		presetId: "codex",
		presetVersion: 2,
		editTool: "apply_patch",
	});
	expect(JSON.parse(await readFile(join(path, "agent-config.json"), "utf8")).config).toMatchObject({
		mode: "codemode_only",
		presetId: "codex",
	});
});

it("migrates a legacy built-in default even when user profiles exist", async () => {
	const path = await home();
	await writeFile(
		join(path, "presets.json"),
		JSON.stringify({ presets: [{ id: "first", name: "First", mode: "classic", editTool: "apply_patch" }] }),
	);
	const store = new AgentConfigStore(path);
	await store.load("codemode_only");
	expect(store.get()).toMatchObject({ mode: "codemode_only" });
	expect(store.get().editTool).toBeUndefined();
});

it("keeps traditional equivalent to standard except for mode, and defaults Codex and DeepSeek to their dialects", () => {
	expect(BUILTIN_PRESETS.map((preset) => preset.id)).toEqual([
		"standard",
		"traditional",
		"codex",
		"deepseek",
		"minimal",
	]);
	const standard = BUILTIN_PRESETS.find((preset) => preset.id === "standard")!;
	const traditional = BUILTIN_PRESETS.find((preset) => preset.id === "traditional")!;
	expect(standard.defaults.mode).toBe("codemode");
	expect(traditional.defaults).toEqual({ ...standard.defaults, mode: "classic" });
	expect(BUILTIN_PRESETS.find((preset) => preset.id === "codex")?.defaults.mode).toBe("codex_vm");
	expect(BUILTIN_PRESETS.find((preset) => preset.id === "deepseek")?.defaults.mode).toBe("ptc");
});

it("folds core tool include/exclude, with explicit feature choices winning", () => {
	expect(
		sanitizeAgentConfig({
			mode: "classic",
			tools: { include: ["Agent", "update_plan", "ask"], exclude: ["browser"] },
			features: { ask: false },
		}),
	).toEqual({
		mode: "classic",
		features: { subagents: true, todo: true, ask: false, browser: false },
	});
});

it("applies preset and config controls to a real session and reloads on change", async () => {
	const path = await home();
	const settings = new ArgonSettingsStore(path);
	await settings.load();
	const registry = await SessionRegistry.create({ argonHome: path, agentDir: join(path, "agent"), settings });
	registries.push(registry);
	await registry.applyPreset({
		presetId: "standard",
		overrides: { shellTool: "none", editTool: "none", features: { subagents: false, todo: false } },
	});
	expect(registry.getPresets().presets).toHaveLength(5);
	expect(registry.getPresets().features.find((feature) => feature.id === "subagents")?.category).toBe("core");
	const managed = await registry.create(path);
	const session = (managed as unknown as { session: AgentSession }).session;
	for (const name of ["bash", "powershell", "edit", "write", "apply_patch", "Agent", "update_plan"])
		expect(session.getActiveToolNames()).not.toContain(name);
	const host = registry as unknown as { load(target: SessionTarget): Promise<ManagedSession> };
	const child = await host.load({
		kind: "subagent",
		config: {
			cwd: path,
			sessionDir: join(path, "agent", "sessions-subagents"),
			parentSessionId: managed.sessionId,
			agent: {
				...BUILTIN_AGENTS[0]!,
				tools: ["read", "edit", "write", "apply_patch", "bash", "powershell", "Agent"],
			},
			task: "Inspect",
			projectTrusted: false,
			permissionMode: "full-access",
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
	for (const name of ["edit", "write", "apply_patch", "bash", "powershell", "Agent"])
		expect(childSession.getActiveToolNames()).not.toContain(name);
	managed.refreshToolSet();
	expect(session.getActiveToolNames()).not.toContain("bash");
	await registry.applyPreset({ presetId: "standard" });
	expect(session.getActiveToolNames()).toContain("bash");
	expect(session.getActiveToolNames()).toContain("Agent");
	expect(session.getActiveToolNames()).toContain("edit");
	await registry.applyPreset({ presetId: "minimal" });
	for (const name of ["bash", "edit", "write", "read"]) expect(session.getActiveToolNames()).toContain(name);
	for (const name of ["Agent", "update_plan", "ask", "browser"])
		expect(session.getActiveToolNames()).not.toContain(name);
	expect(managed.getAvailableTools().find((tool) => tool.name === "Agent")?.feature).toBe("subagents");
});

it.each(["minimal", "disabled"])("hands Codex tools back once and stops processes on %s", async (target) => {
	const path = await home();
	const settings = new ArgonSettingsStore(path);
	await settings.load();
	const registry = await SessionRegistry.create({ argonHome: path, agentDir: join(path, "agent"), settings });
	registries.push(registry);
	await registry.applyPreset({ presetId: "codex" });
	const managed = await registry.create(path);
	const { session, execSessions } = managed as unknown as { session: AgentSession; execSessions: ExecSessionManager };
	expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["exec", "wait", "apply_patch"]));
	managed.refreshToolSet();
	const started = await execSessions.start(
		(signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ exitCode: null }))),
		{ yield_time_ms: 250 },
	);
	expect(started.session_id).toBeDefined();
	if (target === "minimal") await registry.applyPreset({ presetId: "minimal" });
	else await registry.updateSettings({ argon: { presetsEnabled: false } });
	await vi.waitFor(() => expect(execSessions.hasActive).toBe(false));
	await expect(execSessions.poll({ session_id: started.session_id! })).rejects.toThrow(
		"stopped when shell tools were turned off",
	);
	const active = session.getActiveToolNames();
	expect(active).toEqual(expect.arrayContaining(["bash", "read", "edit", "write"]));
	for (const name of ["exec", "wait", "apply_patch", "exec_command", "write_stdin", "view_image"])
		expect(active).not.toContain(name);
	session.setActiveToolsByName(active.filter((name) => name !== "read"));
	managed.refreshToolSet();
	expect(session.getActiveToolNames()).not.toContain("read");
	if (target === "minimal") await registry.applyPreset({ presetId: "codex" });
	else await registry.updateSettings({ argon: { presetsEnabled: true } });
	expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["exec", "wait", "apply_patch"]));
});

it("keeps bash and read for a saved Unified Exec config on a proxy-only sandbox", async () => {
	const path = await home();
	const settings = new ArgonSettingsStore(path, undefined, {
		supported: true,
		mechanism: "bwrap",
		enforcement: "partial",
		networkIsolation: false,
	});
	await settings.load();
	const registry = await SessionRegistry.create({ argonHome: path, agentDir: join(path, "agent"), settings });
	registries.push(registry);
	await registry.saveAgentConfig({
		mode: "codex_vm",
		shellTool: "exec_command",
		tools: { exclude: ["read"], include: ["view_image"] },
	});
	const managed = await registry.create(path);
	const { session } = managed as unknown as { session: AgentSession };
	expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["read", "bash", "exec", "wait"]));
	for (const name of ["exec_command", "write_stdin", "view_image"])
		expect(session.getAllTools().map((tool) => tool.name)).not.toContain(name);
	expect(registry.getPresets().config.shellTool).toBe("exec_command");
});

it("persists first-run progress, deduplicates concurrent updates, finishes and resets without remigrating", async () => {
	const path = await home();
	const store = new OnboardingStore(path);
	await store.load(async () => false);
	expect(store.get()).toEqual({ state: { version: 0, completedSteps: [], done: false }, currentVersion: 2 });
	await Promise.all([
		store.update({ completeSteps: ["models", "models"] }),
		store.update({ completeSteps: ["presets", "models"] }),
	]);
	expect((await store.update({ done: true })).state).toEqual({
		version: 2,
		completedSteps: ["models", "presets"],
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

it.each(["config", "session"])("migrates existing installs with a saved %s", async (kind) => {
	const path = await home();
	if (kind === "config") {
		const store = new AgentConfigStore(path);
		await store.save({ mode: "classic" });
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

it("upgrades only completed old onboarding states and maps legacy profiles step to presets", async () => {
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
	expect(store.get().state).toEqual({ version: 2, completedSteps: ["presets"], done: true });
});

it("freezes Plan Mode availability when a session is created", async () => {
	const path = await home();
	const settings = new ArgonSettingsStore(path);
	await settings.load();
	const registry = await SessionRegistry.create({ argonHome: path, agentDir: join(path, "agent"), settings });
	registries.push(registry);
	const first = await registry.create(path);
	expect(first.snapshot().state.planMode).toMatchObject({ active: false });
	const firstSession = (first as unknown as { session: AgentSession }).session;
	expect(firstSession.getAllTools().find((tool) => tool.name === "exit_plan_mode")?.sourceInfo.path).toBe(
		"builtin:argon-plan-mode",
	);
	await settings.update({ planMode: { enabled: false } });
	expect(first.snapshot().state.planMode).toBeDefined();
	const second = await registry.create(path);
	expect(second.snapshot().state.planMode).toBeUndefined();
	expect(
		(second as unknown as { session: AgentSession }).session
			.getAllTools()
			.some((tool) => tool.name === "exit_plan_mode"),
	).toBe(false);
	first.setPlanMode(true);
	expect(first.snapshot().state.planMode?.active).toBe(true);
	expect(() => second.setPlanMode(true)).toThrow();
	const firstFile = join(path, "persisted-plan.jsonl");
	await writeFile(
		firstFile,
		`${[firstSession.sessionManager.getHeader(), ...firstSession.sessionManager.getEntries()].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
	);
	const reopened = await registry.open(firstFile);
	expect(reopened.snapshot().state.planMode?.active).toBe(true);
	const oldFile = join(path, "old-session.jsonl");
	await writeFile(
		oldFile,
		`${[firstSession.sessionManager.getHeader(), ...firstSession.sessionManager.getEntries().filter((entry) => entry.type !== "custom" || entry.customType !== "argon.plan_mode_available")].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
	);
	const legacy = await registry.open(oldFile);
	expect(legacy.snapshot().state.planMode).toBeUndefined();
	expect(
		(legacy as unknown as { session: AgentSession }).session.sessionManager
			.getEntries()
			.some((entry) => entry.type === "custom" && entry.customType === "argon.plan_mode_available"),
	).toBe(false);
});

it("does not persist session or saved grants for Plan Mode approvals", async () => {
	const path = await home();
	const settings = new ArgonSettingsStore(path);
	await settings.load();
	const registry = await SessionRegistry.create({ argonHome: path, agentDir: join(path, "agent"), settings });
	registries.push(registry);
	const managed = await registry.create(path);
	managed.setPlanMode(true);
	const internal = managed as unknown as {
		decideToolCall(check: unknown, diff: undefined): Promise<{ allow: boolean }>;
		sessionAllowedTools: Set<string>;
		broker: InteractionBroker;
	};
	for (const decision of ["allow_session", "allow_always"] as const) {
		const pending = internal.decideToolCall({ toolCallId: decision, toolName: "third_party", input: {} }, undefined);
		const interaction = internal.broker.list().find((item) => item.kind === "tool_approval");
		expect(interaction).toBeDefined();
		internal.broker.respond(interaction!.id, { decision, rule: { tool: "third_party", pattern: "*" } } as never);
		expect(await pending).toMatchObject({ allow: true });
	}
	expect(internal.sessionAllowedTools.has("third_party")).toBe(false);
	expect(settings.get().permissions.rules).toEqual([]);
});

it("enforces the parent's live Plan Mode in a subagent", async () => {
	const path = await home();
	const settings = new ArgonSettingsStore(path);
	await settings.load();
	const registry = await SessionRegistry.create({ argonHome: path, agentDir: join(path, "agent"), settings });
	registries.push(registry);
	const parent = await registry.create(path);
	parent.setPermissionMode("full-access");
	const parentInternal = parent as unknown as {
		broker: InteractionBroker;
		effectivePermissionMode(): "full-access" | "read-only";
	};
	const host = registry as unknown as { load(target: SessionTarget): Promise<ManagedSession> };
	const child = await host.load({
		kind: "subagent",
		config: {
			cwd: path,
			sessionDir: join(path, "agent", "sessions-subagents"),
			parentSessionId: parent.sessionId,
			agent: BUILTIN_AGENTS[0]!,
			task: "Inspect",
			projectTrusted: false,
			permissionMode: "full-access",
			policy: { deny: [] },
			systemPromptAppendices: [],
			enableExtensions: true,
			enableMcp: false,
			enableSkills: false,
			parentBroker: parentInternal.broker,
			parentAllowedDomains: new Set(),
			getParentPermissionMode: () => parentInternal.effectivePermissionMode(),
			getParentPlanMode: () => parent.snapshot().state.planMode,
		},
	});
	const internal = child as unknown as {
		effectivePermissionMode(): string;
		decideToolCall(check: unknown, diff: undefined): Promise<{ allow: boolean }>;
	};
	expect(child.snapshot().state.planMode).toBeUndefined();
	expect(internal.effectivePermissionMode()).toBe("full-access");
	parent.setPlanMode(true);
	expect(internal.effectivePermissionMode()).toBe("read-only");
	expect(
		await internal.decideToolCall(
			{ toolCallId: "child", toolName: "write", input: { path: join(path, "other") } },
			undefined,
		),
	).toMatchObject({ allow: false });
	parent.setPlanMode(false);
	expect(internal.effectivePermissionMode()).toBe("full-access");
});

it("revokes child subagent exec sessions when parent Plan Mode or permission mode changes", async () => {
	const path = await home();
	const settings = new ArgonSettingsStore(path);
	await settings.load();
	const registry = await SessionRegistry.create({ argonHome: path, agentDir: join(path, "agent"), settings });
	registries.push(registry);
	const parent = await registry.create(path);
	parent.setPermissionMode("workspace-write");
	const parentInternal = parent as unknown as {
		broker: InteractionBroker;
		childPolicyListeners: Set<() => void>;
		effectivePermissionMode(): "workspace-write" | "full-access" | "read-only";
	};
	const host = registry as unknown as { load(target: SessionTarget): Promise<ManagedSession> };
	const child = await host.load({
		kind: "subagent",
		config: {
			cwd: path,
			sessionDir: join(path, "agent", "sessions-subagents"),
			parentSessionId: parent.sessionId,
			agent: BUILTIN_AGENTS[0]!,
			task: "Run",
			projectTrusted: false,
			permissionMode: "workspace-write",
			policy: { deny: [] },
			systemPromptAppendices: [],
			enableExtensions: true,
			enableMcp: false,
			enableSkills: false,
			parentBroker: parentInternal.broker,
			parentAllowedDomains: new Set(),
			onParentPolicyChange: (stop) => {
				parentInternal.childPolicyListeners.add(stop);
				return () => parentInternal.childPolicyListeners.delete(stop);
			},
			getParentPermissionMode: () => parentInternal.effectivePermissionMode(),
			getParentPlanMode: () => parent.snapshot().state.planMode,
		},
	});
	const { execSessions } = child as unknown as { execSessions: ExecSessionManager };
	const startLong = () =>
		execSessions.start(
			(signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve({ exitCode: null }))),
			{ yield_time_ms: 250 },
		);

	const first = await startLong();
	expect(first.session_id).toBeDefined();
	parent.setPlanMode(true);
	await vi.waitFor(() => expect(execSessions.hasActive).toBe(false));
	await expect(execSessions.poll({ session_id: first.session_id! })).rejects.toThrow(
		"stopped when shell tools were turned off",
	);

	parent.setPlanMode(false);
	const second = await startLong();
	expect(second.session_id).toBeDefined();
	parent.setPermissionMode("read-only");
	await vi.waitFor(() => expect(execSessions.hasActive).toBe(false));
	await expect(execSessions.poll({ session_id: second.session_id! })).rejects.toThrow(
		"stopped when shell tools were turned off",
	);
});
