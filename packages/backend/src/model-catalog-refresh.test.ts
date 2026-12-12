import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelsError } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AutoCheckin } from "./auto-checkin.ts";
import { GlobalExtensionHost } from "./global-extension-host.ts";
import type { ManagedSession } from "./managed-session.ts";
import { SessionRegistry } from "./registry.ts";
import { RequestError } from "./request-error.ts";
import { SearchTools } from "./search-tools.ts";
import { ArgonSettingsStore } from "./settings.ts";
import { UploadsGc } from "./uploads-gc.ts";

vi.mock("./magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));

const FOUR_HOURS = 4 * 60 * 60 * 1000;
const success = () => ({ aborted: false, errors: new Map<string, Error>() });
let home: string;
let registry: SessionRegistry | undefined;
const refresh = vi.fn<ModelRuntime["refresh"]>();

beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "argon-model-catalog-"));
	vi.stubEnv("PI_OFFLINE", undefined);
	vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(home, "sessions"));
	refresh.mockReset().mockResolvedValue(success());
	vi.spyOn(ModelRuntime, "create").mockResolvedValue({
		refresh,
		settleCredentialWrites: async () => {},
	} as unknown as ModelRuntime);
	vi.spyOn(SearchTools.prototype, "start").mockResolvedValue(undefined);
	vi.spyOn(GlobalExtensionHost.prototype, "start").mockResolvedValue(undefined);
	vi.spyOn(AutoCheckin.prototype, "start").mockImplementation(() => {});
	vi.spyOn(UploadsGc.prototype, "start").mockImplementation(() => {});
	vi.spyOn(SessionRegistry.prototype, "listProjects").mockResolvedValue([]);
});

afterEach(async () => {
	await registry?.dispose();
	registry = undefined;
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(home, { recursive: true, force: true });
});

async function setup(backgroundModelCatalogRefresh?: boolean) {
	registry = await SessionRegistry.create({
		agentDir: join(home, "agent"),
		argonHome: home,
		settings: new ArgonSettingsStore(home),
		backgroundModelCatalogRefresh,
	});
	return registry;
}

it("maps provider failures and expired OAuth, and refreshes sessions before notifying clients", async () => {
	const registry = await setup();
	expect(refresh).not.toHaveBeenCalled(); // Registries in ordinary tests never fetch catalogs.
	refresh.mockResolvedValue({
		aborted: false,
		errors: new Map([
			["broken", new Error("Network unavailable")],
			["expired", new ModelsError("oauth", "Sign in again")],
			["invalid", new ModelsError("model_validation", "Invalid catalog")],
		]),
	});
	const refreshToolSet = vi.fn();
	(registry as unknown as { sessions: Map<string, ManagedSession> }).sessions.set("session", {
		refreshToolSet,
		dispose: async () => {},
	} as unknown as ManagedSession);
	const event = vi.fn(() => expect(refreshToolSet).toHaveBeenCalledOnce());
	registry.onGlobalEvent(event);
	expect(await registry.refreshModelCatalog()).toEqual({
		failed: [
			{ providerId: "broken", error: "Network unavailable" },
			{ providerId: "invalid", error: "Invalid catalog" },
		],
		reloginRequired: ["expired"],
	});
	expect(refresh).toHaveBeenCalledWith({ allowNetwork: true, force: true, signal: expect.any(AbortSignal) });
	expect(event).toHaveBeenCalledExactlyOnceWith({ type: "providers_changed" });
});

it("rejects offline requests even when PI_OFFLINE is empty", async () => {
	const registry = await setup();
	vi.stubEnv("PI_OFFLINE", "");
	await expect(registry.refreshModelCatalog()).rejects.toMatchObject({ code: "bad_request" });
	expect(refresh).not.toHaveBeenCalled();
});

it("reports aborted refreshes as timeout without notifying clients", async () => {
	const registry = await setup();
	const event = vi.fn();
	registry.onGlobalEvent(event);
	refresh.mockResolvedValue({ ...success(), aborted: true });
	await expect(registry.refreshModelCatalog()).rejects.toBeInstanceOf(RequestError);
	await expect(registry.refreshModelCatalog()).rejects.toMatchObject({ code: "timeout" });
	expect(event).not.toHaveBeenCalled();
});

it("aborts fetching after 15 seconds and clears the in-flight request after failure", async () => {
	const registry = await setup();
	vi.useFakeTimers();
	refresh.mockImplementationOnce(
		(options) =>
			new Promise((_, reject) => {
				options?.signal?.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
			}),
	);
	const request = expect(registry.refreshModelCatalog()).rejects.toMatchObject({ code: "timeout" });
	await vi.advanceTimersByTimeAsync(15_000);
	await request;
	expect(refresh.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
	expect(await registry.refreshModelCatalog()).toEqual({ failed: [], reloginRequired: [] });
	expect(vi.getTimerCount()).toBe(0);
});

it("shares concurrent manual requests and permits another refresh after completion", async () => {
	const registry = await setup();
	const event = vi.fn();
	registry.onGlobalEvent(event);
	let finish!: (value: Awaited<ReturnType<ModelRuntime["refresh"]>>) => void;
	refresh.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	const first = registry.refreshModelCatalog();
	const second = registry.refreshModelCatalog();
	expect(refresh).toHaveBeenCalledOnce();
	finish(success());
	expect(await first).toEqual(await second);
	expect(event).toHaveBeenCalledOnce();
	await registry.refreshModelCatalog();
	expect(refresh).toHaveBeenCalledTimes(2);
});

it("starts without waiting for background fetches and forces queued manual requests without overlap", async () => {
	let finish!: (value: Awaited<ReturnType<ModelRuntime["refresh"]>>) => void;
	refresh.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	const registry = await setup(true);
	expect(refresh).toHaveBeenCalledOnce();
	expect(refresh.mock.calls[0]?.[0]).not.toHaveProperty("force");
	const first = registry.refreshModelCatalog();
	const second = registry.refreshModelCatalog();
	expect(refresh).toHaveBeenCalledOnce();
	finish(success());
	await Promise.all([first, second]);
	expect(refresh).toHaveBeenCalledTimes(2);
	expect(refresh.mock.calls[1]?.[0]?.force).toBe(true);
});

it("repeats background refresh every four hours, skips manual work, and clears its unref'd timer on disposal", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
	const registry = await setup(true);
	await vi.advanceTimersByTimeAsync(0);
	const event = vi.fn();
	registry.onGlobalEvent(event);
	await vi.advanceTimersByTimeAsync(FOUR_HOURS);
	expect(refresh).toHaveBeenCalledTimes(2);
	expect(event).toHaveBeenCalledWith({ type: "providers_changed" });
	const timer = (registry as unknown as { catalogRefreshTimer: NodeJS.Timeout }).catalogRefreshTimer;
	expect(timer.hasRef()).toBe(false);
	await vi.advanceTimersByTimeAsync(FOUR_HOURS - 1);
	let finish!: (value: Awaited<ReturnType<ModelRuntime["refresh"]>>) => void;
	refresh.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	const manual = registry.refreshModelCatalog();
	// Trigger the interval while the manual request is active, before its timeout.
	await vi.advanceTimersByTimeAsync(1);
	expect(refresh).toHaveBeenCalledTimes(3);
	finish(success());
	await expect(manual).resolves.toEqual({ failed: [], reloginRequired: [] });
	await registry.dispose();
	expect(vi.getTimerCount()).toBe(0);
});

it("skips background work offline and suppresses notifications after disposal", async () => {
	vi.stubEnv("PI_OFFLINE", "1");
	const registry = await setup(true);
	expect(refresh).not.toHaveBeenCalled();
	vi.stubEnv("PI_OFFLINE", undefined);
	let finish!: (value: Awaited<ReturnType<ModelRuntime["refresh"]>>) => void;
	refresh.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	const event = vi.fn();
	registry.onGlobalEvent(event);
	const request = registry.refreshModelCatalog();
	await registry.dispose();
	expect(refresh.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
	finish(success());
	await expect(request).rejects.toMatchObject({ code: "disconnected" });
	expect(event).not.toHaveBeenCalled();
	await expect(registry.refreshModelCatalog()).rejects.toMatchObject({ code: "disconnected" });
	expect(refresh).toHaveBeenCalledOnce();
});
