import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseFactory, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { legacyAccountModel, type ManagedSession } from "../src/managed-session.ts";
import { SessionRegistry } from "../src/registry.ts";
import { ArgonSettingsStore } from "../src/settings.ts";

vi.mock("../src/magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
		isPluginProvider() {
			return false;
		}
	},
}));

const base = "faux-account";
const alias = "faux-account@abc123";
const id = "test-model";
let home: string;
let registry: SessionRegistry;

afterEach(async () => {
	vi.restoreAllMocks();
	await registry?.dispose();
	if (home) await rm(home, { recursive: true, force: true });
});

async function setup() {
	home = await mkdtemp(join(tmpdir(), "argon-resume-"));
	const agentDir = join(home, "agent");
	await mkdir(agentDir);
	await writeFile(join(agentDir, "accounts.json"), JSON.stringify({ accounts: [{ id: alias, base }], labels: {} }));
	const create = SessionManager.create.bind(SessionManager);
	vi.spyOn(SessionManager, "create").mockImplementation((cwd, dir, options) =>
		create(cwd, dir ?? join(home, "sessions"), options),
	);
	registry = await SessionRegistry.create({ agentDir, argonHome: home, settings: new ArgonSettingsStore(home) });
	const faux = fauxProvider({ provider: base, api: base, models: [{ id }] });
	const runtime = registry.modelRuntime;
	runtime.registerNativeProvider({
		...faux.provider,
		auth: {
			apiKey: {
				name: "Fixture",
				resolve: async ({ credential }) => (credential ? { auth: { apiKey: credential.key } } : undefined),
			},
		},
	});
	registry.accounts.sync();
	await runtime.setRuntimeApiKey(base, "base-key");
	await runtime.setRuntimeApiKey(alias, "alias-key");
	return faux;
}

async function send(managed: ManagedSession, clientMessageId: string) {
	managed.rename("Test");
	const settled = new Promise<void>((resolve) => {
		const off = managed.subscribe(({ event }) => {
			if (event.type !== "run_settled") return;
			off();
			resolve();
		});
	});
	expect(await managed.prompt({ text: "Hello", clientMessageId })).toBe("started");
	await settled;
	expect(managed.lastRunOutcome).toBe("completed");
}

it("uses the selected credential after saving, unloading and reopening, independent of the new default", async () => {
	const faux = await setup();
	const keys: (string | undefined)[] = [];
	const respond: FauxResponseFactory = (_context, options) => {
		keys.push(options?.apiKey);
		return fauxAssistantMessage("ok");
	};
	faux.setResponses([respond, respond, respond]);
	const first = await registry.create(home);
	await registry.setModel(first.sessionId, { provider: alias, id });
	await send(first, "first");
	const path = first.sessionPath!;
	await registry.unload(first.sessionId);
	const branch = SessionManager.open(path).getBranch();
	expect(branch.findLast((e) => e.type === "message")).toMatchObject({
		message: { role: "assistant", provider: alias },
	});
	const next = await registry.create(home);
	expect(next.snapshot().state.model).toEqual({ provider: alias, id });
	await registry.setModel(next.sessionId, { provider: base, id });
	const reopened = await registry.open(path);
	expect(reopened.snapshot().state.model).toEqual({ provider: alias, id });
	await send(reopened, "continued");
	expect(registry.readSettings(home).pi.defaultModel).toEqual({ provider: base, id });
	const fresh = await registry.create(home);
	expect(fresh.snapshot().state.model).toEqual({ provider: base, id });
	await send(fresh, "fresh");
	expect(keys).toEqual(["alias-key", "alias-key", "base-key"]);
});

it("recovers a legacy branch without writing a new selection or using its sibling's account", async () => {
	const faux = await setup();
	const manager = SessionManager.create(home);
	manager.appendThinkingLevelChange("off");
	const change = manager.appendModelChange(alias, id);
	manager.appendModelChange(base, id);
	manager.appendMessage({ ...fauxAssistantMessage("sibling"), provider: base, model: id, api: base });
	manager.branch(change);
	manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
	manager.appendMessage({ ...fauxAssistantMessage("old"), provider: base, model: id, api: base });
	const path = manager.getSessionFile()!;
	const reopened = await registry.open(path);
	expect(reopened.snapshot().state.model).toEqual({ provider: alias, id });
	expect(
		SessionManager.open(path)
			.getEntries()
			.filter((e) => e.type === "model_change"),
	).toEqual(manager.getEntries().filter((e) => e.type === "model_change"));
	expect(registry.readSettings(home).pi.defaultModel).toBeUndefined();
	const respond = vi.fn<FauxResponseFactory>(() => fauxAssistantMessage("continued"));
	faux.setResponses([respond]);
	await send(reopened, "legacy");
	expect(respond.mock.calls[0]?.[1]?.apiKey).toBe("alias-key");
	expect(
		SessionManager.open(path)
			.getBranch()
			.findLast((e) => e.type === "message"),
	).toMatchObject({
		message: { provider: alias, content: [{ text: "continued" }] },
	});
});

it("only overrides pi for an unambiguous, available native account", async () => {
	await setup();
	const manager = SessionManager.inMemory(home);
	const resolve = () =>
		legacyAccountModel(manager.getBranch(), {
			modelRuntime: registry.modelRuntime,
			nativeAccountBase: (provider) => registry.accounts.nativeAccountBase(provider),
		});
	const reply = (provider: string, model = id) =>
		manager.appendMessage({ ...fauxAssistantMessage("ok"), provider, model, api: base });
	reply(base);
	expect(resolve()).toBeUndefined();
	manager.appendModelChange(`${base}@xyz987`, id);
	reply(base);
	expect(resolve()).toBeUndefined();
	const change = manager.appendModelChange(alias, id);
	expect(resolve()).toBeUndefined();
	reply(alias);
	expect(resolve()).toBeUndefined();
	reply(base, "other-model");
	reply(base);
	expect(resolve()).toBeUndefined();
	manager.branch(change);
	reply("other-provider");
	reply(base);
	expect(resolve()).toBeUndefined();
	manager.branch(change);
	reply(base);
	expect(resolve()).toMatchObject({ provider: alias, id });
	manager.appendModelChange(base, id);
	reply(base);
	expect(resolve()).toBeUndefined();
	manager.branch(change);
	reply(base);
	await registry.modelRuntime.removeRuntimeApiKey(alias);
	expect(resolve()).toBeUndefined();
});
