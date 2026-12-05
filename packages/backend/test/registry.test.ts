import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRef } from "@argon/shared";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { ManagedSession, type SessionTarget } from "../src/managed-session.ts";
import { SessionRegistry } from "../src/registry.ts";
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
	home = mkdtempSync(join(tmpdir(), "argon-registry-"));
	vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(home, "sessions"));
	vi.spyOn(ModelRuntime, "create").mockResolvedValue({
		settleCredentialWrites: async () => {},
		getModel: () => undefined,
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
		createdAt: 1,
		snapshot: () => ({ state: { cwd: home, items } }),
	});
	const sessions = (registry as unknown as { sessions: Map<string, unknown> }).sessions;
	sessions.set("blank", fake("blank", []));
	sessions.set("starting", fake("starting", [], true));
	sessions.set("asked", fake("asked", [{ kind: "user", text: "hi" }]));
	const listed = await registry!.list();
	expect(listed.map((s) => s.sessionId).sort()).toEqual(["asked", "starting"]);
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

it.each(["restore", "project", "projectModel", "projectThinking", "unknown", "auth", "same"] as const)(
	"restores project model and thinking on create: %s",
	async (scenario) => {
		await setup();
		const r = registry!;
		const ref = { provider: "base@account", id: "remembered" };
		const state = {
			cwd: home,
			model: scenario === "same" ? ref : { provider: "global", id: "default" },
			thinkingLevel: "high",
			toolPreset: "codemode",
			toolPresetPending: true,
		};
		const session = {
			isReadOnly: false,
			snapshot: () => ({ state }),
			setModel: vi.fn(async (model: ModelRef) => {
				if (scenario === "auth") throw new Error("Missing auth");
				state.model = model;
			}),
			setThinkingLevel: vi.fn(),
			dispose: vi.fn(),
		} as unknown as ManagedSession;
		await r.recordLastUsed({
			isReadOnly: false,
			snapshot: () => ({ state: { ...state, model: ref } }),
		} as ManagedSession);
		if (scenario === "project" || scenario === "projectModel" || scenario === "projectThinking") {
			const { mkdirSync } = await import("node:fs");
			mkdirSync(join(home, ".argon"));
			writeFileSync(
				join(home, ".argon", "settings.json"),
				JSON.stringify({
					defaultProvider: scenario !== "projectThinking" ? "explicit" : undefined,
					defaultModel: scenario !== "projectThinking" ? "project" : undefined,
					defaultThinkingLevel: scenario !== "projectModel" ? "low" : undefined,
				}),
			);
		}
		vi.spyOn(r.modelRuntime, "getModel").mockReturnValue(scenario === "unknown" ? undefined : (ref as never));
		const load = vi.spyOn(ManagedSession, "load").mockResolvedValue(session);
		const internal = r as unknown as {
			register(session: ManagedSession): void;
			withPackageResources<T>(operation: () => Promise<T>): Promise<T>;
			loadWithResources(target: SessionTarget): Promise<ManagedSession>;
		};
		vi.spyOn(internal, "register").mockImplementation(() => {});
		vi.spyOn(internal, "withPackageResources").mockImplementation(async (operation) => operation());
		await r.create(home);
		expect(load.mock.calls[0]?.[0]).toMatchObject({
			kind: "new",
			cwd: home,
			lastUsed: { model: ref, thinkingLevel: "high", toolPreset: "codemode" },
		});
		if (scenario === "restore" || scenario === "auth" || scenario === "projectThinking")
			expect(session.setModel).toHaveBeenCalledWith(ref, r.modelRuntime);
		else expect(session.setModel).not.toHaveBeenCalled();
		if (scenario === "project" || scenario === "projectThinking")
			expect(session.setThinkingLevel).not.toHaveBeenCalled();
		else expect(session.setThinkingLevel).toHaveBeenCalledWith("high");
		if (["unknown", "auth", "project", "projectModel"].includes(scenario))
			expect(state.model).toEqual({ provider: "global", id: "default" });
		vi.mocked(session.setModel).mockClear();
		vi.mocked(session.setThinkingLevel).mockClear();
		await internal.loadWithResources({ kind: "open", sessionPath: "/existing.jsonl" });
		await internal.loadWithResources({ kind: "subagent", config: { cwd: home } as never });
		expect(session.setModel).not.toHaveBeenCalled();
		expect(session.setThinkingLevel).not.toHaveBeenCalled();
	},
);

it("never records read-only sessions", async () => {
	await setup();
	const snapshot = vi.fn();
	await registry!.recordLastUsed({ isReadOnly: true, snapshot } as unknown as ManagedSession);
	expect(snapshot).not.toHaveBeenCalled();
});

it("lists feature metadata and marks fallback edit tools without a session", async () => {
	await setup();
	const result = registry!.listPresets();
	expect(result.features).toHaveLength(4);
	expect(result.features?.every((feature) => feature.inScope === undefined)).toBe(true);
	for (const name of ["edit", "write", "apply_patch"])
		expect(result.tools?.find((tool) => tool.name === name)?.feature).toBe("edit");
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
