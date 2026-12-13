import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	truncateSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@argon/shared";
import * as piSdk from "@earendil-works/pi-coding-agent";
import {
	CONFIG_DIR_NAME,
	DefaultResourceLoader,
	ModelRuntime,
	ProjectTrustStore,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_EXTENSION_NAMES } from "../src/builtin-extensions.ts";
import { ExtensionConfigStore, extensionId } from "../src/extension-config.ts";
import { ManagedSession } from "../src/managed-session.ts";
import { resolveProjectTrustWithExtensions } from "../src/project-trust.ts";
import type { SessionRegistry } from "../src/registry.ts";
import { createHandlers } from "../src/server.ts";
import { ArgonSettingsStore } from "../src/settings.ts";

vi.mock(import("@earendil-works/pi-coding-agent"), async (importOriginal) => {
	const actual = await importOriginal();
	return { ...actual, createAgentSessionServices: vi.fn(actual.createAgentSessionServices) };
});

let root: string;
let agentDir: string;
let cwd: string;
let store: ExtensionConfigStore;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "argon-extensions-"));
	agentDir = join(root, "agent");
	cwd = join(root, "project");
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
	store = new ExtensionConfigStore(agentDir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function addExtension(name: string): string {
	const path = join(agentDir, "extensions", `${name}.js`);
	// Importing this code is an error; listing and disabled loading must never execute it.
	writeFileSync(path, `throw new Error("SHOULD_NOT_EXECUTE"); export default function() {}`);
	return path;
}

describe("extension GUI bridge", () => {
	it("publishes client metadata and serves cached scripts and modules until reload", async () => {
		const path = join(root, "client.js");
		const module = join(root, "client.mjs");
		const oversized = join(root, "oversized.js");
		const invalid = join(root, "invalid.mjs");
		const moduleCode = "export default () => {};\n";
		const code = "window.counter = '计数';\n";
		const contribution = { slot: "sidePanel.tab", id: "counter", title: "Counter" };
		const services = vi.mocked(piSdk.createAgentSessionServices);
		const createServices = piSdk.createAgentSessionServices;
		services.mockImplementationOnce((options) => {
			const factories = options?.resourceLoaderOptions?.extensionFactories ?? [];
			return createServices({
				...options,
				resourceLoaderOptions: {
					...options?.resourceLoaderOptions,
					extensionFactories: [
						...factories,
						{
							name: "test-client",
							factory(pi) {
								pi.events.on("argon:ui:hello", () => {
									pi.events.emit("argon:ui:serve", {
										namespace: "test",
										handle: () => {
											writeFileSync(path, code);
											writeFileSync(module, moduleCode);
											writeFileSync(invalid, Buffer.from([0xff]));
											writeFileSync(oversized, "");
											truncateSync(oversized, 2 * 1024 * 1024 + 1);
											pi.events.emit("argon:ui:client", {
												namespace: "test",
												path,
												module: invalid,
												contributes: [{ ...contribution, id: "bad/id" }],
											});
											pi.events.emit("argon:ui:client", {
												namespace: "test",
												path,
												module,
												contributes: [contribution, { ...contribution, id: "bad/id" }],
											});
											pi.events.emit("argon:ui:client", { namespace: "module-only", module, contributes: [] });
											pi.events.emit("argon:ui:client", {
												namespace: "script-only",
												path,
												module: invalid,
												contributes: [],
											});
											pi.events.emit("argon:ui:client", { namespace: "oversized", path: oversized, contributes: [] });
											pi.events.emit("argon:ui:client", {
												namespace: "missing",
												path: join(root, "missing.js"),
												contributes: [],
											});
											unlinkSync(path);
											unlinkSync(module);
											return true;
										},
									});
								});
							},
						},
					],
				},
			});
		});
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
		});
		const create = vi.spyOn(SessionManager, "create").mockReturnValue(SessionManager.inMemory(cwd));
		let session: ManagedSession | undefined;
		try {
			session = await ManagedSession.load(
				{ kind: "new", cwd },
				{
					agentDir,
					modelRuntime,
					settings: new ArgonSettingsStore(root),
					extensionConfig: store,
					resolveProjectTrust: async () => ({ trusted: false, info: { status: "untrusted" } }),
				},
			);
			const events: SessionEvent[] = [];
			session.subscribe(({ event }) => events.push(event));
			await session.callExtension("test", "register", undefined);
			const hash = createHash("sha256").update(code).digest("hex");
			const moduleHash = createHash("sha256").update(moduleCode).digest("hex");
			const client = { hash, moduleHash, contributes: [contribution] };
			const scriptOnly = { hash, contributes: [] };
			const moduleOnly = { moduleHash, contributes: [] };
			expect(events.filter((event) => event.type === "extension_client_changed")).toEqual([
				{ type: "extension_client_changed", namespace: "test", client: scriptOnly },
				{ type: "extension_client_changed", namespace: "test", client },
				{ type: "extension_client_changed", namespace: "module-only", client: moduleOnly },
				{ type: "extension_client_changed", namespace: "script-only", client: scriptOnly },
			]);
			expect(session.snapshot().state.extensionClients).toEqual({
				test: client,
				"module-only": moduleOnly,
				"script-only": scriptOnly,
			});

			const registry = {
				require: () => ({
					isReadOnly: true,
					getExtensionClientModule: session?.getExtensionClientModule.bind(session),
				}),
			} as unknown as SessionRegistry;
			const handler = createHandlers(registry, {} as never, {} as never)["extensions.clientModule"];
			const params = { sessionId: session.snapshot().state.sessionId, namespace: "test" };
			await expect(handler(params, {} as never)).resolves.toEqual({ hash, code });
			await expect(handler({ ...params, kind: "module" }, {} as never)).resolves.toEqual({
				hash: moduleHash,
				code: moduleCode,
			});
			await expect(handler({ ...params, namespace: "module-only", kind: "module" }, {} as never)).resolves.toEqual({
				hash: moduleHash,
				code: moduleCode,
			});
			await expect(handler({ ...params, namespace: "module-only" }, {} as never)).rejects.toThrow(
				"No extension UI client",
			);
			await expect(handler({ ...params, namespace: "script-only" }, {} as never)).resolves.toEqual({ hash, code });
			await expect(handler({ ...params, namespace: "script-only", kind: "module" }, {} as never)).rejects.toThrow(
				"No extension UI client",
			);
			for (const namespace of ["oversized", "missing"])
				await expect(handler({ ...params, namespace }, {} as never)).rejects.toThrow("No extension UI client");
			await session.refreshProjectTrust(true);
			expect(events).toContainEqual({ type: "extension_client_changed", namespace: "test" });
			expect(session.snapshot().state.extensionClients).toEqual({});
			await expect(handler(params, {} as never)).rejects.toThrow("No extension UI client");
		} finally {
			await session?.dispose();
			await modelRuntime.settleCredentialWrites();
			create.mockRestore();
		}
	});

	it("forwards state, events, calls and reloads through a real extension", async () => {
		const path = join(agentDir, "extensions", "ui.js");
		writeFileSync(
			path,
			`export default function(pi) {
			pi.events.on("argon:ui:hello", () => {
				pi.events.emit("argon:ui:serve", { namespace: "test", handle: (method, params) => {
					if (method === "bad") return 1n;
					pi.events.emit("argon:ui:event", { namespace: "test", name: "called", data: params });
					return params;
				} });
				pi.events.emit("argon:ui:state", { namespace: "test", state: { ready: true } });
			});
		}`,
		);
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
		});
		const create = vi.spyOn(SessionManager, "create").mockReturnValue(SessionManager.inMemory(cwd));
		let session: ManagedSession | undefined;
		try {
			session = await ManagedSession.load(
				{ kind: "new", cwd },
				{
					agentDir,
					modelRuntime,
					settings: new ArgonSettingsStore(root),
					extensionConfig: store,
					resolveProjectTrust: async () => ({ trusted: false, info: { status: "untrusted" } }),
				},
			);
			expect(session.snapshot().state.extensionStates).toEqual({ test: { ready: true } });
			const events: SessionEvent[] = [];
			session.subscribe(({ event }) => events.push(event));
			expect(await session.callExtension("test", "echo", { value: 1 })).toEqual({ value: 1 });
			expect(events).toContainEqual({ type: "extension_event", namespace: "test", name: "called", data: { value: 1 } });
			await expect(session.callExtension("missing", "get", undefined)).rejects.toThrow("No extension UI handler");
			await expect(session.callExtension("test", "bad", undefined)).rejects.toThrow("not JSON serializable");
			await session.refreshProjectTrust(true);
			expect(events).toContainEqual({ type: "extension_state_changed", namespace: "test" });
			expect(session.snapshot().state.extensionStates).toEqual({ test: { ready: true } });
		} finally {
			await session?.dispose();
			await modelRuntime.settleCredentialWrites();
			create.mockRestore();
		}
	});
});

describe("global extension configuration", () => {
	it("reports loaded builtins at startup and after policy reloads", async () => {
		await store.change("builtin:subagent", { enabled: false });
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
		});
		const create = vi.spyOn(SessionManager, "create").mockReturnValue(SessionManager.inMemory(cwd));
		let session: ManagedSession | undefined;
		try {
			session = await ManagedSession.load(
				{ kind: "new", cwd },
				{
					agentDir,
					modelRuntime,
					settings: new ArgonSettingsStore(root),
					extensionConfig: store,
					sessionHost: {
						spawnSubagent: async () => {
							throw new Error("unused");
						},
					} as never,
					resolveProjectTrust: async () => ({ trusted: false, info: { status: "untrusted" } }),
				},
			);
			expect(session.snapshot().state.loadedExtensions).not.toContain("builtin:subagent");
			const events: string[][] = [];
			session.subscribe(({ event }) => {
				if (event.type === "extensions_loaded") events.push(event.ids);
			});
			await store.change("builtin:subagent", { enabled: true });
			await session.refreshProjectTrust(true);
			expect(events.at(-1)).toContain("builtin:subagent");
			expect(session.snapshot().state.builtinSubagentTools).toBe(true);
			expect(session.snapshot().state.yieldedBuiltins).toBeUndefined();
			const competitor = join(agentDir, "extensions", "alternate-agent.js");
			writeFileSync(
				competitor,
				`export default function(pi) {
				pi.registerTool({ name: "Agent", label: "Alternate", description: "Owns Agent", parameters: {type: "object", properties: {}}, async execute() { throw Error("unused"); } });
			}`,
			);
			await session.refreshProjectTrust(true);
			expect(session.snapshot().state.builtinSubagentTools).toBe(false);
			expect(session.snapshot().state.yieldedBuiltins).toContain("builtin:subagent");
			expect(session.getAvailableTools().some((tool) => tool.name === "Agent" && tool.source !== "builtin")).toBe(true);
			unlinkSync(competitor);
			await session.refreshProjectTrust(true);
			expect(session.snapshot().state.builtinSubagentTools).toBe(true);
			expect(session.snapshot().state.yieldedBuiltins).toBeUndefined();

			// pi omits conflicting replaceable extensions before registration.
			const goalCompetitor = join(agentDir, "extensions", "alternate-goal.js");
			writeFileSync(
				goalCompetitor,
				`export default function(pi) {
				pi.registerCommand("goal", { description: "Custom goal", async handler() {} });
				pi.registerTool({ name: "update_plan", label: "Custom plan", description: "Custom plan",
					parameters: { type: "object", properties: {} }, async execute() { throw Error("unused"); } });
			}`,
			);
			await session.refreshProjectTrust(true);
			const goalState = session.snapshot().state;
			expect(goalState.loadedExtensions).not.toContain("builtin:goal");
			expect(goalState.loadedExtensions).not.toContain("builtin:todo");
			expect(goalState.yieldedBuiltins).toEqual(["builtin:goal", "builtin:todo"]);
			await store.change("builtin:goal", { enabled: false });
			await session.refreshProjectTrust(true);
			expect(session.snapshot().state.yieldedBuiltins).toEqual(["builtin:todo"]);
			await store.change("builtin:goal", { enabled: true });
			unlinkSync(goalCompetitor);
			await session.refreshProjectTrust(true);
			expect(session.snapshot().state.loadedExtensions).toEqual(
				expect.arrayContaining(["builtin:goal", "builtin:todo"]),
			);
			expect(session.snapshot().state.yieldedBuiltins).toBeUndefined();
			await store.change("builtin:subagent", { enabled: false });
			await session.refreshProjectTrust(true);
			expect(events.at(-1)).not.toContain("builtin:subagent");
			expect(session.snapshot().state.builtinSubagentTools).toBe(false);
			expect(session.snapshot().state.yieldedBuiltins).toBeUndefined();
		} finally {
			await session?.dispose();
			await modelRuntime.settleCredentialWrites();
			create.mockRestore();
		}
	});
	it("discovers builtins and user files without executing code or installing missing packages", async () => {
		const path = addExtension("custom");
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ packages: ["npm:argon-nonexistent-test-package"] }),
		);
		const result = await store.list();
		expect(result.items).toContainEqual(expect.objectContaining({ path, builtin: false, enabled: true }));
		expect(result.items).toContainEqual(expect.objectContaining({ id: "builtin:mcp", builtin: true }));
		expect(result.warnings.join(" ")).toContain("argon-nonexistent-test-package");
		expect(existsSync(join(agentDir, "npm", "node_modules", "argon-nonexistent-test-package"))).toBe(false);
	});

	it("persists toggles and serializes concurrent writes without losing either change", async () => {
		await Promise.all([
			store.change("builtin:mcp", { enabled: false }),
			store.change("builtin:codemode", { enabled: false }),
		]);
		const reopened = new ExtensionConfigStore(agentDir);
		const { items } = await reopened.list();
		expect(items.find((item) => item.id === "builtin:mcp")?.enabled).toBe(false);
		expect(items.find((item) => item.id === "builtin:codemode")?.enabled).toBe(false);
		await reopened.change("builtin:mcp", { enabled: true });
		expect((await reopened.list()).items.find((item) => item.id === "builtin:mcp")?.enabled).toBe(true);
	});

	it("removes only discovered user entries, retaining source files and rejecting builtin/forged ids", async () => {
		const path = addExtension("custom");
		const item = (await store.list()).items.find((item) => item.path === path)!;
		await store.change(item.id, { remove: true });
		await store.change(item.id, { remove: true }); // idempotent
		expect((await store.list()).items.some((entry) => entry.id === item.id)).toBe(false);
		expect(readFileSync(path, "utf8")).toContain("SHOULD_NOT_EXECUTE");
		expect(store.allowsLoaded(path)).toBe(false);
		await expect(store.change("builtin:mcp", { remove: true })).rejects.toThrow("cannot be removed");
		await expect(store.change(`path:${join(root, "outside")}`, { remove: true })).rejects.toThrow("Unknown");
	});

	it("does not load a disabled file in the pre-trust or final pass; protected inline factories still load", async () => {
		const path = addExtension("custom");
		const item = (await store.list()).items.find((item) => item.path === path)!;
		await store.change(item.id, { enabled: false });
		let inlineLoads = 0;
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			extensionFilter: store.filter,
			extensionFactories: [
				() => {
					inlineLoads++;
				},
			],
		});
		const preTrust = await loader.loadProjectTrustExtensions();
		expect(preTrust.errors).toEqual([]);
		expect(preTrust.extensions.some((extension) => extension.path === path)).toBe(false);
		await loader.reload();
		expect(loader.getExtensions().errors).toEqual([]);
		expect(inlineLoads).toBeGreaterThan(0);
		// Without the policy the fixture's import does run, proving the filter is before execution.
		await store.change(item.id, { enabled: true });
		await loader.reload();
		expect(loader.getExtensions().errors.some((error) => error.error.includes("SHOULD_NOT_EXECUTE"))).toBe(true);
	});

	it("global builtin denial wins over an explicit project enable, and takes effect on reload", async () => {
		writeFileSync(join(cwd, CONFIG_DIR_NAME, "settings.json"), JSON.stringify({ extensions: ["+builtin:mcp"] }));
		const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
		let loads = 0;
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			extensionFilter: store.filter,
			extensionFactories: [
				{
					name: "mcp",
					builtin: true,
					factory: () => {
						loads++;
					},
				},
			],
		});
		await store.change("builtin:mcp", { enabled: false });
		await loader.reload();
		expect(loads).toBe(0);
		await store.change("builtin:mcp", { enabled: true });
		await loader.reload();
		expect(loads).toBe(1);
		await store.change("builtin:mcp", { enabled: false });
		await loader.reload();
		expect(loader.getExtensions().extensions).toHaveLength(0);
	});

	it("uses a package-relative identity across versions and project installations", () => {
		const resource = (packageRoot: string, source: string) => ({
			path: join(packageRoot, "extensions", "tool.ts"),
			enabled: true,
			metadata: { source, packageRoot, scope: "user" as const, origin: "package" as const },
		});
		expect(extensionId(resource("/global/npm/pkg", "npm:@scope/pkg@1.0.0"))).toBe(
			extensionId(resource("/project/npm/pkg", "npm:@scope/pkg@2.0.0")),
		);
		expect(extensionId(resource("/global/npm/pkg", "npm:@scope/pkg"))).toBe(
			extensionId(resource("/global/npm/pkg", "npm:@scope/pkg@1.0.0")),
		);
	});

	it("removing one package extension preserves its sibling and package files", async () => {
		const pkg = join(root, "package");
		mkdirSync(pkg);
		writeFileSync(join(pkg, "package.json"), JSON.stringify({ pi: { extensions: ["a.js", "b.js"] } }));
		writeFileSync(join(pkg, "a.js"), 'throw new Error("REMOVED_EXTENSION_EXECUTED"); export default function() {}');
		writeFileSync(join(pkg, "b.js"), "export default function() {}");
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [pkg] }));
		const removed = (await store.list()).items.find((item) => item.path === join(pkg, "a.js"))!;
		await store.change(removed.id, { remove: true });
		const loader = new DefaultResourceLoader({ cwd, agentDir, extensionFilter: store.filter });
		await loader.reload();
		expect(loader.getExtensions().errors).toEqual([]);
		expect(loader.getExtensions().extensions.map((extension) => extension.path)).toContain(join(pkg, "b.js"));
		expect(existsSync(join(pkg, "a.js"))).toBe(true);
		expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).packages).toEqual([pkg]);
	});

	it("explicit reload re-reads external edits, allowing removed items to be restored", async () => {
		const path = addExtension("custom");
		const item = (await store.list()).items.find((item) => item.path === path)!;
		await store.change(item.id, { remove: true });
		writeFileSync(store.path, "{}");
		await store.refresh();
		expect((await store.list()).items.some((entry) => entry.id === item.id)).toBe(true);
		expect(store.allowsLoaded(path)).toBe(true);
	});

	it("re-evaluates a newly enabled trust extension BEFORE importing project code on a real SDK reload", async () => {
		const guard = join(agentDir, "extensions", "guard.js");
		writeFileSync(guard, 'export default pi => { pi.on("project_trust", () => ({ trusted: "no" })); };');
		const item = (await store.list()).items.find((entry) => entry.path === guard)!;
		await store.change(item.id, { enabled: false });
		for (const name of BUILTIN_EXTENSION_NAMES) await store.change(`builtin:${name}`, { enabled: false });
		const projectExtensions = join(cwd, CONFIG_DIR_NAME, "extensions");
		mkdirSync(projectExtensions);
		const marker = join(root, "project-executed");
		writeFileSync(
			join(projectExtensions, "probe.js"),
			`
			import { writeFileSync } from "node:fs";
			writeFileSync(${JSON.stringify(marker)}, "executed");
			export default function() {}
		`,
		);
		const trustStore = new ProjectTrustStore(agentDir);
		trustStore.set(cwd, true);
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
		});
		const create = vi.spyOn(SessionManager, "create").mockReturnValue(SessionManager.inMemory(cwd));
		let session: ManagedSession | undefined;
		try {
			session = await ManagedSession.load(
				{ kind: "new", cwd },
				{
					agentDir,
					modelRuntime,
					settings: new ArgonSettingsStore(root),
					extensionConfig: store,
					resolveProjectTrust: (cwd, defaultTrust, extensions, onError) =>
						resolveProjectTrustWithExtensions(cwd, trustStore, new Map(), defaultTrust, extensions, onError),
				},
			);
			expect(existsSync(marker)).toBe(true);
			unlinkSync(marker);
			await store.change(item.id, { enabled: true });
			await session.refreshProjectTrust(true);
			expect(session.snapshot().state.projectTrust?.status).toBe("untrusted");
			expect(existsSync(marker)).toBe(false);
		} finally {
			await session?.dispose();
			await modelRuntime.settleCredentialWrites();
			create.mockRestore();
		}
	});
});

it("lists hidden entries only on request and can disable or re-enable them", async () => {
	const path = addExtension("hidden");
	const item = (await store.list()).items.find((item) => item.path === path)!;
	expect(item.package).toBeUndefined();
	expect((await store.list()).items.find((item) => item.builtin)?.package).toBeUndefined();
	await store.change(item.id, { remove: true });
	expect((await store.list()).items.some((entry) => entry.id === item.id)).toBe(false);
	expect((await store.list(true)).items).toContainEqual({ ...item, hidden: true, enabled: false });
	await store.change(item.id, { enabled: false });
	expect((await store.list(true)).items).toContainEqual({ ...item, hidden: true, enabled: false });
	await store.change(item.id, { enabled: true });
	expect((await store.list()).items).toContainEqual(item);
	expect(JSON.parse(readFileSync(store.path, "utf8"))[item.id]).toEqual({ enabled: true });
	await expect(store.change("path:missing", { enabled: true })).rejects.toThrow("Unknown");
});

it.each(["ssh://git@example.com/org/repo", "git:git@host:org/repo", "git://example.com/org/repo"])(
	"honors old path policies for %s before import and during listing and changes",
	async (source) => {
		const path = join(root, "pkg", "a.js");
		const resource = {
			path,
			enabled: true,
			metadata: { source, packageRoot: join(root, "pkg"), scope: "user" as const, origin: "package" as const },
		};
		const id = extensionId(resource);
		expect(id).toBe(JSON.stringify([source, "a.js"]));
		writeFileSync(store.path, JSON.stringify({ [`path:${path}`]: { enabled: false, removed: true } }));
		await store.refresh();
		expect(store.filter(resource)).toBe(false);
		expect(store.allowsLoaded(path)).toBe(false);
		const { DefaultPackageManager } = await import("@earendil-works/pi-coding-agent");
		const spy = vi
			.spyOn(DefaultPackageManager.prototype, "resolve")
			.mockResolvedValue({ extensions: [resource], skills: [], prompts: [], themes: [] });
		try {
			expect((await store.list()).items).toEqual([]);
			expect((await store.list(true)).items[0]).toMatchObject({ id, hidden: true, enabled: false, package: source });
			await store.change(`path:${path}`, { enabled: true });
			expect(store.filter(resource)).toBe(true);
			expect(store.allowsLoaded(path)).toBe(true);
			await store.change(id, { remove: true });
			expect(store.filter(resource)).toBe(false);
		} finally {
			spy.mockRestore();
		}
	},
);
