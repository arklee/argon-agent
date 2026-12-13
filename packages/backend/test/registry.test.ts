import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRef } from "@argon/shared";
import { getBuiltinModel } from "@earendil-works/pi-ai/providers/all";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { ManagedSession, type SessionTarget } from "../src/managed-session.ts";
import { SessionRegistry } from "../src/registry.ts";
import { RequestError } from "../src/request-error.ts";
import { SessionIndex } from "../src/session-index.ts";
import { SessionPrefs } from "../src/session-prefs.ts";
import { ArgonSettingsStore } from "../src/settings.ts";
import { listSessionFiles, UploadsGc } from "../src/uploads-gc.ts";

vi.mock("../src/magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));
vi.mock(import("../src/uploads-gc.ts"), async (original) => ({
	...(await original()),
	listSessionFiles: vi.fn(async () => []),
}));

let home: string;
let registry: SessionRegistry | undefined;
afterEach(async () => {
	await registry?.dispose();
	registry = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	if (home) rmSync(home, { recursive: true, force: true });
});

async function setup() {
	vi.mocked(listSessionFiles).mockResolvedValue([]);
	home = mkdtempSync(join(tmpdir(), "argon-registry-"));
	vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(home, "sessions"));
	vi.spyOn(ModelRuntime, "create").mockResolvedValue({
		settleCredentialWrites: async () => {},
	} as unknown as ModelRuntime);
	vi.spyOn(SessionIndex.prototype, "list").mockResolvedValue([]);
	vi.spyOn(SessionRegistry.prototype, "listProjects").mockResolvedValue([{ cwd: home }]);
	vi.spyOn(
		SessionRegistry.prototype as unknown as { isProjectTrusted(cwd: string): boolean },
		"isProjectTrusted",
	).mockReturnValue(true);
	const settings = SettingsManager.inMemory({ sessionDir: "extra" });
	vi.spyOn(SettingsManager, "create").mockReturnValue(settings);
	let scan: (() => Promise<Iterable<string>>) | undefined;
	vi.spyOn(UploadsGc.prototype, "start").mockImplementation(function (this: UploadsGc) {
		scan = (this as unknown as { options: { listSessionFiles(): Promise<Iterable<string>> } }).options.listSessionFiles;
	});
	registry = await SessionRegistry.create({ agentDir: home, argonHome: home, settings: new ArgonSettingsStore(home) });
	return { scan: scan!, settings };
}

it("aborts GC reference collection on an extra session directory scan error", async () => {
	const { scan } = await setup();
	const error = Object.assign(new Error("denied"), { code: "EACCES" });
	vi.mocked(listSessionFiles).mockImplementation(async (dir) => {
		if (dir === join(home, "extra")) throw error;
		return [];
	});
	await expect(scan()).rejects.toBe(error);
});

it("broadcasts global extension changes and attempts every session even if one reload fails", async () => {
	await setup();
	const event = vi.fn();
	registry!.onGlobalEvent(event);
	const failed = {
		sessionId: "failed",
		configRefreshPending: true,
		refreshProjectTrust: vi.fn().mockRejectedValue(new Error("broken")),
	};
	const idle = {
		sessionId: "idle",
		configRefreshPending: false,
		refreshProjectTrust: vi.fn().mockResolvedValue(undefined),
	};
	const sessions = (registry as unknown as { sessions: Map<string, unknown> }).sessions;
	sessions.set(failed.sessionId, failed);
	sessions.set(idle.sessionId, idle);
	try {
		await expect(registry!.changeExtension("builtin:mcp", { enabled: false })).rejects.toThrow("settings saved");
		expect(failed.refreshProjectTrust).toHaveBeenCalledWith(true);
		expect(idle.refreshProjectTrust).toHaveBeenCalledWith(true);
		expect(event).toHaveBeenCalledWith({ type: "extensions_changed" });
		const status = await registry!.listExtensions();
		expect(status.pendingSessions).toEqual(["failed"]);
		expect(status.items.find((item) => item.id === "builtin:mcp")?.enabled).toBe(false);
	} finally {
		sessions.clear();
	}
});

it("refreshes existing session tool sets after updating OpenAI features", async () => {
	await setup();
	const refreshToolSet = vi.fn(() => {
		expect(registry!.readSettings(undefined).argon.openaiFeatures).toBe("on");
	});
	const sessions = (registry as unknown as { sessions: Map<string, unknown> }).sessions;
	sessions.set("session", { refreshToolSet });
	try {
		await registry!.updateSettings({ argon: { openaiFeatures: "on" } });
		expect(refreshToolSet).toHaveBeenCalledOnce();
	} finally {
		sessions.clear();
	}
});

it("only tolerates settings creation errors, not errors inspecting settings", async () => {
	const { scan, settings } = await setup();
	vi.mocked(listSessionFiles).mockResolvedValue([]);
	vi.spyOn(settings, "getSessionDir").mockImplementation(() => {
		throw new Error("invalid directory");
	});
	await expect(scan()).rejects.toThrow("invalid directory");
	vi.mocked(SettingsManager.create).mockImplementation(() => {
		throw new Error("unreadable settings");
	});
	await expect(scan()).resolves.toEqual([]);
});

it("prunes missing external sessions before collecting GC references", async () => {
	const { scan } = await setup();
	const prefs = (registry as unknown as { prefs: SessionPrefs }).prefs;
	const kept = join(home, "kept.jsonl");
	writeFileSync(kept, "");
	await prefs.addExternalSession(kept);
	await prefs.addExternalSession(join(home, "gone.jsonl"));
	await expect(scan()).resolves.toEqual([kept]);
	expect(new SessionPrefs(home).externalSessions()).toEqual([kept]);
});

it("flushes pending preference writes before disposal completes", async () => {
	await setup();
	const prefs = (registry as unknown as { prefs: SessionPrefs }).prefs;
	void prefs.setArchived("session", true);
	await registry!.dispose();
	expect(new SessionPrefs(home).isArchived("session")).toBe(true);
	registry = undefined;
});

it("leaves blank new sessions out of the list until something happens in them", async () => {
	await setup();
	const fake = (sessionId: string, items: unknown[], isRunning = false) => ({
		sessionId,
		isRunning,
		isListedRunning: isRunning,
		createdAt: 1,
		snapshot: () => ({ state: { cwd: home, items } }),
	});
	const sessions = (registry as unknown as { sessions: Map<string, unknown> }).sessions;
	sessions.set("blank", fake("blank", []));
	sessions.set("starting", fake("starting", [], true));
	sessions.set("asked", fake("asked", [{ kind: "user", text: "hi" }]));
	const listed = await registry!.list();
	expect(listed.map((s) => s.sessionId).sort()).toEqual(["asked", "starting"]);
	expect(await registry!.list(undefined, "blank")).toContainEqual(
		expect.objectContaining({ sessionId: "blank", loaded: true }),
	);
	expect(listed.find((s) => s.sessionId === "asked")?.firstMessage).toBe("hi");
	sessions.clear();
});

it("returns project policy in cwd-specific settings", async () => {
	await setup();
	const set = { permissionRules: [{ tool: "edit" }], allowedDomains: ["project.example"] };
	await registry!.updateArgonProject({ cwd: home, set });
	expect(registry!.readSettings(home).argonProject).toEqual(set);
	expect(registry!.readSettings(undefined).argonProject).toBeUndefined();
});

it("persists and clears custom project display names in projects.json", async () => {
	await setup();
	vi.mocked(SessionRegistry.prototype.listProjects).mockRestore();
	await registry!.updateProject({ cwd: "/repo", name: "  My Repo  " });
	expect(await registry!.listProjects()).toEqual([{ cwd: "/repo", name: "My Repo" }]);
	await registry!.updateProject({ cwd: "/repo", name: "   " });
	expect(await registry!.listProjects()).toEqual([]);
});

it("resolves explicit pool selections and clears the default for concrete selections", async () => {
	await setup();
	const r = registry!;
	const sessions = (r as unknown as { sessions: Map<string, unknown> }).sessions;
	const setModel = vi.fn();
	sessions.set("pool-test", { setModel });
	const pick = vi
		.spyOn(r.accountPool, "pick")
		.mockReturnValue({ model: { provider: "base@a", id: "m" }, pool: "base" });
	try {
		await r.setModel("pool-test", { provider: "base", id: "m", pool: true });
		expect(pick).toHaveBeenCalledWith("base", "m");
		expect(setModel).toHaveBeenLastCalledWith({ provider: "base@a", id: "m" }, expect.anything(), "base");
		expect(r.accounts.poolDefault).toEqual({ provider: "base", id: "m" });
		await r.setModel("pool-test", { provider: "base@b", id: "m" });
		expect(setModel).toHaveBeenLastCalledWith({ provider: "base@b", id: "m" }, expect.anything(), undefined);
		expect(r.accounts.poolDefault).toBeUndefined();
	} finally {
		sessions.clear();
	}
});

it("only reapplies the default pool to matching new sessions, leaving resumed accounts intact", async () => {
	await setup();
	const r = registry!;
	r.accounts.setPoolDefault({ provider: "base", id: "m" });
	vi.spyOn(r.accounts, "pool").mockReturnValue({ enabled: true, strategy: "rotate", exclude: [] });
	const pick = vi
		.spyOn(r.accountPool, "pick")
		.mockReturnValue({ model: { provider: "base@b", id: "m" }, pool: "base" });
	let model: ModelRef = { provider: "base@a", id: "m" };
	const session = {
		snapshot: () => ({ state: { model } }),
		setModel: vi.fn(),
		dispose: vi.fn(),
	} as unknown as ManagedSession;
	vi.spyOn(ManagedSession, "load").mockResolvedValue(session);
	const internal = r as unknown as {
		loadWithResources(target: SessionTarget): Promise<ManagedSession>;
		register(session: ManagedSession): void;
	};
	vi.spyOn(internal, "register").mockImplementation(() => {});
	await internal.loadWithResources({ kind: "new", cwd: home });
	expect(session.setModel).toHaveBeenLastCalledWith({ provider: "base@b", id: "m" }, expect.anything(), "base");
	expect(pick).toHaveBeenCalledTimes(1);
	await internal.loadWithResources({ kind: "open", sessionPath: "/session.jsonl" });
	model = { provider: "other", id: "m" };
	await internal.loadWithResources({ kind: "new", cwd: home });
	model = { provider: "base", id: "other-model" };
	await internal.loadWithResources({ kind: "new", cwd: home });
	expect(pick).toHaveBeenCalledTimes(1);
});

it("lists feature metadata and marks fallback edit tools without a session", async () => {
	await setup();
	const result = registry!.getPresets();
	expect(result.features).toHaveLength(7);
	expect(result.features.filter((feature) => feature.category === "core")).toHaveLength(4);
	expect(result.features.every((feature) => feature.inScope === undefined)).toBe(true);
	for (const name of ["edit", "write", "apply_patch"])
		expect(result.tools.find((tool) => tool.name === name)?.feature).toBe("edit");
});
it("refreshes tool sets for search and preset changes but ignores the migrated legacy flag", async () => {
	await setup();
	const refreshToolSet = vi.fn();
	const sessions = (registry as unknown as { sessions: Map<string, unknown> }).sessions;
	sessions.set("session", { refreshToolSet });
	try {
		await registry!.updateSettings({ argon: { webSearch: { mode: "current" } } });
		await registry!.updateSettings({ argon: { presetsEnabled: false } });
		expect(refreshToolSet).toHaveBeenCalledTimes(2);
		await registry!.updateSettings({ argon: { gptApplyPatch: false } });
		expect(refreshToolSet).toHaveBeenCalledTimes(2);
	} finally {
		sessions.clear();
	}
});

it("migrates legacy Codex web search configuration once without overriding choices", async () => {
	await setup();
	const r = registry! as unknown as {
		agentConfig: { save(config: unknown): Promise<unknown>; get(): { features?: Record<string, boolean> } };
		migrateLegacyWebSearch(): Promise<void>;
	};
	await r.agentConfig.save({ mode: "classic", features: { "codex-web-run": true, "web-search": false } });
	await r.migrateLegacyWebSearch();
	expect(r.agentConfig.get().features).toEqual({ "web-search": false });
	expect(
		(registry as unknown as { options: { settings: ArgonSettingsStore } }).options.settings.get().webSearch?.mode,
	).toBe("codex");
	await r.migrateLegacyWebSearch();
	expect(r.agentConfig.get().features).toEqual({ "web-search": false });
});

it("keeps parents with active subagents loaded and stops them on deletion", async () => {
	await setup();
	let active = true;
	const dispose = vi.fn(async () => {
		active = false;
	});
	const parent = {
		sessionId: "parent",
		sessionPath: join(home, "unsaved.jsonl"),
		isReadOnly: false,
		isRunning: false,
		get hasActiveSubagents() {
			return active;
		},
		get isListedRunning() {
			return active;
		},
		createdAt: 1,
		snapshot: () => ({ state: { cwd: home, items: [] } }),
		dispose,
	};
	const sessions = (registry as unknown as { sessions: Map<string, unknown> }).sessions;
	sessions.set(parent.sessionId, parent);
	expect((await registry!.list()).find((item) => item.sessionId === "parent")?.running).toBe(true);
	await registry!.unload(parent.sessionId);
	expect(dispose).not.toHaveBeenCalled();
	expect(sessions.has("parent")).toBe(true);
	await registry!.delete(parent.sessionPath);
	expect(dispose).toHaveBeenCalledOnce();
	expect(active).toBe(false);
	expect(sessions.has("parent")).toBe(false);
});

it("broadcasts session-list changes when subagent activity flips", async () => {
	await setup();
	const events = vi.fn();
	registry!.onGlobalEvent((event) => {
		if (event.type === "sessions_changed") events(event);
	});
	let active = false;
	let listener!: (event: { event: { type: string } }) => void;
	const parent = {
		sessionId: "parent-events",
		isReadOnly: false,
		sessionPath: undefined,
		get isListedRunning() {
			return active;
		},
		subscribe: (handler: typeof listener) => {
			listener = handler;
		},
		onIdleStateChanged: vi.fn(),
		resumeAfterRegister: () => {},
		snapshot: () => ({ state: { cwd: home } }),
	};
	(registry as unknown as { register: (session: unknown) => void }).register(parent);
	events.mockClear();
	active = true;
	listener({ event: { type: "subagent_changed" } });
	listener({ event: { type: "subagent_changed" } });
	expect(events).toHaveBeenCalledTimes(1);
	expect(events).toHaveBeenCalledWith({ type: "sessions_changed" });
	active = false;
	listener({ event: { type: "subagent_changed" } });
	expect(events).toHaveBeenCalledTimes(2);
	(registry as unknown as { sessions: Map<string, unknown> }).sessions.delete(parent.sessionId);
});

it("lists thinking levels per provider and refreshes capabilities", async () => {
	await setup();
	const id = "gpt-6.3-astra";
	const openai = getBuiltinModel("openai", id)!;
	const codex = getBuiltinModel("openai-codex", id)!;
	const getAvailable = vi.fn().mockResolvedValue([openai, codex, { ...openai, id: "plain", reasoning: false }]);
	registry!.modelRuntime.getAvailable = getAvailable;
	expect((await registry!.listModels()).models.map((m) => m.thinkingLevels)).toEqual([
		["low", "medium", "high", "xhigh", "max"],
		["minimal", "low", "medium", "high", "xhigh", "max"],
		["off"],
	]);
	getAvailable.mockResolvedValue([
		{ ...openai, thinkingLevelMap: { off: null, minimal: null, high: null, xhigh: "xhigh" } },
	]);
	expect((await registry!.listModels()).models[0]?.thinkingLevels).toEqual(["low", "medium", "xhigh"]);
});

it("persists only known subagent thinking preferences", async () => {
	await setup();
	const store = new ArgonSettingsStore(home);
	await store.update({ subagents: { ...store.get().subagents, thinking: { valid: "max", bad: "ultra" } } });
	const reloaded = new ArgonSettingsStore(home);
	await reloaded.load();
	expect(reloaded.get().subagents?.thinking).toEqual({ valid: "max" });
});

it("remembers current model thinking and restores it on selection while saving the global model", async () => {
	const { settings } = await setup();
	const sessions = (registry as unknown as { sessions: Map<string, unknown> }).sessions;
	const session = {
		setModel: vi.fn((next: ModelRef) => {
			model = next;
		}),
		setThinkingLevel: vi.fn(),
		snapshot: () => ({ state: { model, modelPool: model.provider === "base@a" ? "base" : undefined } }),
	};
	let model: ModelRef = { provider: "base@a", id: "m" };
	sessions.set("test", session);
	try {
		await registry!.setThinkingLevel("test", "max");
		await registry!.setModel("test", { provider: "other", id: "m" });
		await registry!.setThinkingLevel("test", "low");
		await registry!.setModel("test", { provider: "base@b", id: "m" });
		expect(session.setThinkingLevel.mock.calls).toEqual([["max"], ["low"], ["max"]]);
		expect(settings.getGlobalSettings().defaultProvider).toBe("base@b");
		expect(settings.getGlobalSettings().defaultModel).toBe("m");
		// writePiSettings opens its own SettingsManager: fail every instance's write.
		const write = vi.spyOn(SettingsManager.prototype, "setDefaultModelAndProvider").mockImplementation(() => {
			throw new Error("write failed");
		});
		await expect(registry!.setModel("test", { provider: "base", id: "m" })).resolves.toBeUndefined();
		expect(write).toHaveBeenCalled();
		write.mockRestore();
	} finally {
		sessions.clear();
	}
});

it("moves blank sessions to a picked model and thinking level, but not used, running or subagent ones", async () => {
	await setup();
	const sessions = (registry as unknown as { sessions: Map<string, unknown> }).sessions;
	const fake = (opts: { used?: boolean; running?: boolean; parent?: string; readOnly?: boolean }) => ({
		setModel: vi.fn(),
		setThinkingLevel: vi.fn(),
		hasUserMessage: () => opts.used ?? false,
		isRunning: opts.running ?? false,
		isReadOnly: opts.readOnly ?? false,
		snapshot: () => ({ state: { model: { provider: "p@a", id: "m" }, parentSessionId: opts.parent } }),
	});
	const active = fake({ used: true });
	const blank = fake({});
	const others = [fake({ used: true }), fake({ running: true }), fake({ parent: "x" }), fake({ readOnly: true })];
	sessions.set("active", active);
	sessions.set("blank", blank);
	for (const [i, s] of others.entries()) sessions.set(`other${i}`, s);
	try {
		await registry!.setModel("active", { provider: "p", id: "n" });
		expect(blank.setModel).toHaveBeenCalledWith({ provider: "p", id: "n" }, expect.anything(), undefined);
		await registry!.setThinkingLevel("active", "low");
		expect(blank.setThinkingLevel).toHaveBeenCalledWith("low");
		for (const other of others) {
			expect(other.setModel).not.toHaveBeenCalled();
			expect(other.setThinkingLevel).not.toHaveBeenCalled();
		}
	} finally {
		sessions.clear();
	}
});

it("applies remembered thinking only to new ordinary sessions", async () => {
	await setup();
	const prefs = (registry as unknown as { modelPrefs: import("../src/model-prefs.ts").ModelPrefs }).modelPrefs;
	await prefs.setThinkingLevel({ provider: "base", id: "m" }, "high");
	const session = {
		snapshot: () => ({ state: { model: { provider: "base@a", id: "m" } } }),
		setThinkingLevel: vi.fn(),
		isReadOnly: false,
	} as unknown as ManagedSession;
	vi.spyOn(ManagedSession, "load").mockResolvedValue(session);
	const internal = registry as unknown as {
		loadWithResources(target: SessionTarget): Promise<ManagedSession>;
		register(session: ManagedSession): void;
	};
	vi.spyOn(internal, "register").mockImplementation(() => {});
	await internal.loadWithResources({ kind: "new", cwd: home });
	await internal.loadWithResources({ kind: "new", cwd: home, parentSession: "parent" });
	await internal.loadWithResources({ kind: "open", sessionPath: "/session" });
	await internal.loadWithResources({ kind: "subagent", config: {} as never });
	expect(session.setThinkingLevel).toHaveBeenCalledOnce();
	expect(session.setThinkingLevel).toHaveBeenCalledWith("high");
});

it("rejects archiving a running session, but allows unarchiving and archiving once idle", async () => {
	await setup();
	const sessions = (registry as unknown as { sessions: Map<string, unknown> }).sessions;
	const sessionPath = join(home, "running.jsonl");
	const session = { sessionPath, isListedRunning: true };
	sessions.set("running", session);
	try {
		await expect(registry!.setArchived(sessionPath, true)).rejects.toMatchObject({
			constructor: RequestError,
			code: "conflict",
		});
		await expect(registry!.setArchived(sessionPath, false)).resolves.toBeUndefined();
		session.isListedRunning = false;
		await expect(registry!.setArchived(sessionPath, true)).resolves.toBeUndefined();
	} finally {
		sessions.clear();
	}
});
