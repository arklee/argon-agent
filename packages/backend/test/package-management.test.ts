import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
	CONFIG_DIR_NAME,
	DefaultPackageManager,
	DefaultResourceLoader,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, type Mock, vi } from "vitest";
import { ExtensionConfigStore } from "../src/extension-config.ts";
import { PackageManagement, packageKind } from "../src/package-management.ts";
import { SessionRegistry } from "../src/registry.ts";

let root: string;
let agentDir: string;
let release: Mock<() => void>;
let reserve: Mock<() => () => void>;
let reload: Mock<() => Promise<void>>;
let changed: Mock<() => void>;
let service: PackageManagement;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "argon-packages-"));
	agentDir = join(root, "agent");
	mkdirSync(agentDir);
	release = vi.fn();
	reserve = vi.fn(() => release);
	reload = vi.fn(async () => {});
	changed = vi.fn();
	service = new PackageManagement(agentDir, { reserve, reload, changed });
});
afterEach(async () => {
	await service.dispose();
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

async function finished() {
	await vi.waitFor(async () => expect((await service.status()).operation?.state).not.toBe("running"));
	return (await service.status()).operation!;
}

it("installs a local package with the real SDK, flushes settings before reload, and uninstalls without deleting source", async () => {
	const source = join(root, "local-package");
	mkdirSync(source);
	writeFileSync(join(source, "package.json"), JSON.stringify({ pi: { extensions: ["index.js"] } }));
	writeFileSync(
		join(source, "index.js"),
		'export default pi => pi.registerCommand("package-probe", { handler: async () => {} });',
	);
	// A project config under the manager cwd must never be included, modified, or installed.
	mkdirSync(join(agentDir, CONFIG_DIR_NAME));
	const projectSettings = join(agentDir, CONFIG_DIR_NAME, "settings.json");
	const projectContent = JSON.stringify({ packages: ["npm:must-not-install"], npmCommand: ["must-not-run"] });
	writeFileSync(projectSettings, projectContent);
	const loader = new DefaultResourceLoader({ cwd: root, agentDir });
	reload.mockImplementation(async () => {
		await loader.reload();
	});
	const request = { requestId: "local", action: "install" as const, source };
	expect(service.start(request).state).toBe("running");
	expect((await finished()).state).toBe("succeeded");
	expect(loader.getExtensions().extensions.map((e) => e.path)).toContain(join(source, "index.js"));
	const configuredSource = (await service.status()).items[0]!.source;
	expect((await service.status()).items).toEqual([
		{
			source: configuredSource,
			kind: "local",
			installed: true,
			path: source,
			contents: { extensions: 1, skills: 0, prompts: 0, themes: 0 },
		},
	]);
	expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).packages).toEqual([configuredSource]);
	expect(readFileSync(projectSettings, "utf8")).toBe(projectContent);
	expect(service.start(request).state).toBe("succeeded");
	expect(reload).toHaveBeenCalledTimes(1);
	service.start({ requestId: "remove", action: "uninstall", source: configuredSource });
	expect((await finished()).state).toBe("succeeded");
	expect((await service.status()).items).toEqual([]);
	expect(existsSync(join(source, "index.js"))).toBe(true);
	expect(loader.getExtensions().extensions).toEqual([]);
	expect(release).toHaveBeenCalledTimes(2);
});

it("holds the reservation through installation and reload, deduplicates retries and rejects a second operation", async () => {
	let finishInstall!: () => void;
	const install = vi.spyOn(DefaultPackageManager.prototype, "installAndPersist").mockImplementation(
		() =>
			new Promise<void>((r) => {
				finishInstall = r;
			}),
	);
	let finishReload!: () => void;
	reload.mockImplementation(
		() =>
			new Promise<void>((r) => {
				finishReload = r;
			}),
	);
	const request = { requestId: "first", action: "install" as const, source: root };
	service.start(request);
	service.start(request);
	expect(() => service.start({ ...request, requestId: "second" })).toThrow("in progress");
	expect(() => service.start({ ...request, source: agentDir })).toThrow("already used");
	await vi.waitFor(() => expect(install).toHaveBeenCalledTimes(1));
	expect(release).not.toHaveBeenCalled();
	finishInstall();
	await vi.waitFor(async () => expect((await service.status()).operation?.phase).toBe("reload"));
	expect(release).not.toHaveBeenCalled();
	finishReload();
	expect((await finished()).state).toBe("succeeded");
	expect(release).toHaveBeenCalledTimes(1);
});

it("reports missing backend commands without starting installation and releases the reservation", async () => {
	service = new PackageManagement(agentDir, { reserve, reload, changed }, { commandAvailable: () => false });
	const install = vi.spyOn(DefaultPackageManager.prototype, "installAndPersist");
	service.start({ requestId: "missing", action: "install", source: "git:github.com/example/package" });
	expect(await finished()).toMatchObject({
		state: "failed",
		error: expect.stringContaining("not found on the backend: git"),
	});
	expect(install).not.toHaveBeenCalled();
	expect(reload).not.toHaveBeenCalled();
	expect(release).toHaveBeenCalledOnce();
});

it("only updates exact configured global sources and preserves a bounded progress snapshot", async () => {
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:example"] }));
	service = new PackageManagement(agentDir, { reserve, reload, changed }, { commandAvailable: () => true });
	const callbacks: Parameters<DefaultPackageManager["setProgressCallback"]>[0][] = [];
	vi.spyOn(DefaultPackageManager.prototype, "setProgressCallback").mockImplementation((callback) => {
		callbacks.push(callback);
	});
	const update = vi.spyOn(DefaultPackageManager.prototype, "update").mockImplementation(async () => {
		for (let i = 0; i < 40; i++)
			callbacks.at(-1)?.({ type: "progress", action: "update", source: "npm:example", message: `step ${i}` });
	});
	service.start({ requestId: "unknown", action: "update", source: "npm:other" });
	expect((await finished()).state).toBe("failed");
	expect(update).not.toHaveBeenCalled();
	service.start({ requestId: "update", action: "update", source: "npm:example" });
	expect((await finished()).messages).toHaveLength(30);
	expect(update).toHaveBeenCalledExactlyOnceWith("npm:example");
	expect((await service.status()).operation?.messages.at(-1)).toBe("step 39");
});

it("distinguishes a successful package change from a failed conversation reload", async () => {
	reload.mockRejectedValue(new Error("reload failed"));
	service.start({ requestId: "reload-failure", action: "install", source: root });
	expect(await finished()).toMatchObject({ state: "succeeded", reloadError: "Error: reload failed" });
	expect((await service.status()).items).toHaveLength(1);
});

it("does not claim success when SDK settings persistence reports an error", async () => {
	const settingsManager = SettingsManager.inMemory();
	const manager = new DefaultPackageManager({ cwd: root, agentDir, settingsManager });
	vi.spyOn(settingsManager, "drainErrors").mockReturnValue([{ scope: "global", error: new Error("disk full") }]);
	service = new PackageManagement(
		agentDir,
		{ reserve, reload, changed },
		{
			createManager: () => ({ manager, settingsManager }),
		},
	);
	service.start({ requestId: "disk", action: "install", source: root });
	expect(await finished()).toMatchObject({ state: "failed", error: expect.stringContaining("disk full") });
	expect(reload).not.toHaveBeenCalled();
});

it("does not reserve or mutate when conversations are busy or a source is invalid", async () => {
	reserve.mockImplementation(() => {
		throw new Error("Wait for conversations");
	});
	expect(() => service.start({ requestId: "busy", action: "install", source: root })).toThrow("Wait for conversations");
	expect((await service.status()).operation).toBeUndefined();
	expect(() => service.start({ requestId: "invalid", action: "install", source: "--flag" })).toThrow("absolute path");
	expect(() => service.start({ requestId: "invalid", action: "install", source: "npm:foo\nbar" })).toThrow("Invalid");
});

it("reserves registry access across asynchronous preflight and rejects new work during maintenance", async () => {
	// Exercise the actual registry gate without starting model/plugin services.
	const registry = Object.create(SessionRegistry.prototype) as SessionRegistry;
	Object.assign(registry, { packageReservation: false, resourceUsers: 0 });
	let finish!: () => void;
	const pending = registry.withPackageResources(
		() =>
			new Promise<void>((r) => {
				finish = r;
			}),
	);
	expect((registry as unknown as { resourceUsers: number }).resourceUsers).toBe(1);
	finish();
	await pending;
	expect((registry as unknown as { resourceUsers: number }).resourceUsers).toBe(0);
	Object.assign(registry, { packageReservation: true });
	const action = vi.fn();
	await expect(registry.withPackageResources(action)).rejects.toThrow("maintenance");
	expect(action).not.toHaveBeenCalled();
});

it("keeps a package task running across WebSocket disconnect and exposes it after reconnect", async () => {
	const { loadConfig } = await import("../src/config.ts");
	const { startServer } = await import("../src/server.ts");
	const { PROTOCOL_VERSION } = await import("@argon/shared");
	const { default: WebSocket } = await import("ws");
	const listeners = new Set<(event: import("@argon/shared").GlobalEvent) => void>();
	let finishReload!: () => void;
	reload.mockImplementation(
		() =>
			new Promise<void>((r) => {
				finishReload = r;
			}),
	);
	changed.mockImplementation(() => {
		for (const listener of listeners) listener({ type: "packages_changed" });
	});
	const registry = {
		packages: service,
		onGlobalEvent: (listener: (event: import("@argon/shared").GlobalEvent) => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	} as unknown as SessionRegistry;
	const config = loadConfig({ ARGON_HOME: root, ARGON_PORT: "0", ARGON_TOKEN: "test-package-token" });
	const server = await startServer(registry, config);
	const sockets: InstanceType<typeof WebSocket>[] = [];
	async function connect() {
		const socket = new WebSocket(server.url);
		sockets.push(socket);
		const welcome = new Promise<import("@argon/shared").ServerFrame>((resolve, reject) => {
			socket.once("error", reject);
			socket.once("message", (data) => resolve(JSON.parse(data.toString())));
		});
		socket.once("open", () =>
			socket.send(
				JSON.stringify({
					kind: "hello",
					protocolVersion: PROTOCOL_VERSION,
					token: "test-package-token",
					clientName: "package-test",
				}),
			),
		);
		expect(await welcome).toMatchObject({ kind: "welcome", capabilities: expect.arrayContaining(["packages.manage"]) });
		return socket;
	}
	function request(socket: InstanceType<typeof WebSocket>, method: string, params: unknown) {
		const id = crypto.randomUUID();
		return new Promise<Extract<import("@argon/shared").ServerFrame, { kind: "response" }>>((resolve) => {
			const listener = (data: import("ws").RawData) => {
				const frame = JSON.parse(data.toString());
				if (frame.kind === "response" && frame.id === id) {
					socket.off("message", listener);
					resolve(frame);
				}
			};
			socket.on("message", listener);
			socket.send(JSON.stringify({ kind: "request", id, method, params }));
		});
	}
	try {
		const first = await connect();
		const params = { requestId: "disconnect", action: "install", source: root };
		expect(await request(first, "packages.change", params)).toMatchObject({ ok: true, result: { state: "running" } });
		first.terminate();
		await vi.waitFor(async () => expect((await service.status()).operation?.phase).toBe("reload"));
		const second = await connect();
		expect(await request(second, "packages.list", {})).toMatchObject({
			ok: true,
			result: { operation: { id: "disconnect", state: "running", phase: "reload" } },
		});
		finishReload();
		await finished();
		expect(await request(second, "packages.change", params)).toMatchObject({
			ok: true,
			result: { state: "succeeded" },
		});
		expect(reload).toHaveBeenCalledOnce();
	} finally {
		finishReload?.();
		for (const socket of sockets) socket.terminate();
		await server.close();
	}
});

it.each([
	["npm:@scope/pkg@1", "npm"],
	["git:github.com/org/repo", "git"],
	["git:github:org/repo", "git"],
	["git:org/repo", "git"],
	["git://example.com/org/repo", "git"],
	["https://example.com/org/repo", "git"],
	["http://example.com/org/repo", "git"],
	["ssh://git@example.com/org/repo", "git"],
	["git:git@host:org/repo", "git"],
	// pi 1.7 loads a bare SCP source as a local path.
	["git@host:repo", "local"],
	["/absolute/package", "local"],
	["./relative/package", "local"],
	["~/package", "local"],
	["https://", "local"],
])("classifies %s as %s", (source, kind) => {
	expect(packageKind(source)).toBe(kind);
});

it("counts package resources regardless of extension policy and exposes the matching package source", async () => {
	const source = join(root, "resources");
	mkdirSync(source);
	writeFileSync(
		join(source, "package.json"),
		JSON.stringify({
			pi: {
				extensions: ["a.js", "b.js"],
				skills: ["skill"],
				prompts: ["prompt.md"],
				themes: ["theme.json"],
			},
		}),
	);
	for (const file of ["a.js", "b.js"]) writeFileSync(join(source, file), 'throw new Error("DO_NOT_IMPORT");');
	mkdirSync(join(source, "skill"));
	writeFileSync(join(source, "skill", "SKILL.md"), "---\nname: skill\ndescription: fixture\n---\nTest");
	writeFileSync(join(source, "prompt.md"), "Test prompt");
	writeFileSync(join(source, "theme.json"), "{}");
	service.start({ requestId: "resources", action: "install", source });
	expect((await finished()).state).toBe("succeeded");
	const store = new ExtensionConfigStore(agentDir);
	const item = (await store.list()).items.find((item) => item.path === join(source, "a.js"))!;
	expect(item.package).toBe((await service.status()).items[0]!.source);
	await store.change(item.id, { remove: true });
	expect((await service.status()).items[0]!.contents).toEqual({ extensions: 2, skills: 1, prompts: 1, themes: 1 });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:missing-fixture"] }));
	expect((await service.status()).items[0]).toMatchObject({ installed: false, contents: undefined });
});

it("expands home only for install and preserves exact configured sources for update/uninstall", async () => {
	const install = vi.spyOn(DefaultPackageManager.prototype, "installAndPersist").mockResolvedValue();
	service.start({ requestId: "home-install", action: "install", source: "~/fixture" });
	await finished();
	expect(install).toHaveBeenCalledWith(join(homedir(), "fixture"), { local: false });
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: ["~/fixture"] }));
	service.start({ requestId: "home-update", action: "update", source: "~/fixture" });
	expect(await finished()).toMatchObject({
		source: "~/fixture",
		error: expect.stringContaining("Local packages are updated"),
	});
	const remove = vi.spyOn(DefaultPackageManager.prototype, "removeAndPersist").mockResolvedValue(true);
	service.start({ requestId: "home-remove", action: "uninstall", source: "~/fixture" });
	expect((await finished()).state).toBe("succeeded");
	expect(remove).toHaveBeenCalledWith("~/fixture", { local: false });
});

it("preserves the maintenance classification of every existing protocol method", async () => {
	const { PACKAGE_LOCK } = await import("../src/server.ts");
	const free = new Set([
		"audio.transcriptionStatus",
		"audio.services",
		"audio.start",
		"audio.append",
		"audio.finish",
		"audio.cancel",
		"sessions.list",
		"sessions.attach",
		"sessions.detach",
		"sessions.reportEditorText",
		"sessions.abort",
		"sessions.stopProcess",
		"extensions.list",
		"extensions.clientModule",
		"extensions.globalUi",
		"settings.get",
		"webSearch.services",
		"projects.list",
		"resources.list",
		"resources.readText",
	]);
	for (const method of free) expect(PACKAGE_LOCK[method as keyof typeof PACKAGE_LOCK]).toBe("free");
	for (const [method, mode] of Object.entries(PACKAGE_LOCK)) {
		const previouslyBlocked =
			/^(sessions|extensions|settings|projects|mcp|resources|webSearch|audio)\./.test(method) && !free.has(method);
		expect(mode, method).toBe(previouslyBlocked ? "exclusive" : "free");
	}
});

it("prepares Bun with progress, applies it to the real manager and never persists npmCommand", async () => {
	const phases: string[] = [];
	let finishDownload!: (path: string) => void;
	const ensureManagedBun = vi.fn(async (progress: (p: { received: number; total?: number }) => void) => {
		progress({ received: 10, total: 20 });
		return new Promise<string>((resolve) => {
			finishDownload = resolve;
		});
	});
	service = new PackageManagement(
		agentDir,
		{ reserve, reload, changed },
		{
			commandAvailable: () => false,
			ensureManagedBun,
		},
	);
	const install = vi.spyOn(DefaultPackageManager.prototype, "install").mockImplementation(async function (
		this: DefaultPackageManager,
		source,
	) {
		// Exercise pi's actual argument selection and persistence without launching a process.
		const manager = this as unknown as {
			getNpmCommand(): { command: string };
			getNpmInstallArgs(specs: string[], root: string): string[];
		};
		expect(manager.getNpmCommand().command).toBe("/managed/bun");
		expect(manager.getNpmInstallArgs([source], agentDir)).toContain("--omit=peer");
	});
	changed.mockImplementation(() => {
		void service.status().then((s) => phases.push(s.operation?.phase ?? ""));
	});
	service.start({ requestId: "bun", action: "install", source: "npm:fixture" });
	await vi.waitFor(() => expect(ensureManagedBun).toHaveBeenCalledOnce());
	expect((await service.status()).operation).toMatchObject({ phase: "prepare", download: { received: 10, total: 20 } });
	expect(install).not.toHaveBeenCalled();
	finishDownload("/managed/bun");
	expect((await finished()).state).toBe("succeeded");
	expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))).toEqual({ packages: ["npm:fixture"] });
	expect(phases).toContain("prepare");
	expect(release).toHaveBeenCalledOnce();
});

it("reports failed Bun preparation and does not install or reload", async () => {
	service = new PackageManagement(
		agentDir,
		{ reserve, reload, changed },
		{
			commandAvailable: () => false,
			ensureManagedBun: async () => {
				throw new Error("Failed to prepare Bun from https://mirror.example/bun: offline");
			},
		},
	);
	const install = vi.spyOn(DefaultPackageManager.prototype, "installAndPersist");
	service.start({ requestId: "download-failure", action: "install", source: "npm:fixture" });
	expect(await finished()).toMatchObject({
		state: "failed",
		error: expect.stringContaining("https://mirror.example/bun"),
	});
	expect(install).not.toHaveBeenCalled();
	expect(reload).not.toHaveBeenCalled();
	expect(release).toHaveBeenCalledOnce();
});

const realBun = (process.env.PATH ?? "")
	.split(delimiter)
	.map((dir) => join(dir, process.platform === "win32" ? "bun.exe" : "bun"))
	.find((path) => existsSync(path));
it.skipIf(!realBun)(
	"installs and uninstalls a local npm-style package using real Bun with npm absent from PATH",
	async () => {
		const source = join(root, "bun-fixture");
		mkdirSync(source);
		writeFileSync(join(source, "package.json"), JSON.stringify({ name: "argon-bun-fixture", version: "1.0.0" }));
		const oldPath = process.env.PATH;
		const oldCache = process.env.BUN_INSTALL_CACHE_DIR;
		process.env.BUN_INSTALL_CACHE_DIR = join(root, "bun-cache");
		process.env.PATH = "";
		try {
			service = new PackageManagement(
				agentDir,
				{ reserve, reload, changed },
				{
					bunForPackages: async () => ({ kind: "bun-system", command: realBun! }),
				},
			);
			const spec = `npm:argon-bun-fixture@file:${source}`;
			service.start({ requestId: "real-bun", action: "install", source: spec });
			{
				const result = await finished();
				expect(result.state, result.error).toBe("succeeded");
			}
			expect(existsSync(join(agentDir, "npm", "node_modules", "argon-bun-fixture", "package.json"))).toBe(true);
			expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).npmCommand).toBeUndefined();
			service.start({ requestId: "real-bun-remove", action: "uninstall", source: spec });
			{
				const result = await finished();
				expect(result.state, result.error).toBe("succeeded");
			}
		} finally {
			if (oldCache === undefined) delete process.env.BUN_INSTALL_CACHE_DIR;
			else process.env.BUN_INSTALL_CACHE_DIR = oldCache;
			if (oldPath === undefined) delete process.env.PATH;
			else process.env.PATH = oldPath;
		}
	},
);
