import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { BackendConfig } from "../src/config.ts";
import { SessionRegistry } from "../src/registry.ts";
import { createHandlers, PACKAGE_LOCK } from "../src/server.ts";
import { webSearchKeys } from "../src/web-search/keys.ts";

it("lists only configuration metadata, validates mutations and refreshes every session after key changes", async () => {
	const argonHome = await mkdtemp(join(tmpdir(), "argon-search-rpc-"));
	vi.stubEnv("BRAVE_API_KEY", "");
	const refresh = vi.fn();
	const registry = { refreshWebSearchFeatures: refresh } as unknown as SessionRegistry;
	const handlers = createHandlers(registry, { argonHome } as BackendConfig, {} as never);
	try {
		expect(PACKAGE_LOCK["webSearch.services"]).toBe("free");
		expect(PACKAGE_LOCK["webSearch.setKey"]).toBe("exclusive");
		expect(await handlers["webSearch.setKey"]({ service: "brave", key: " test-key " }, {} as never)).toEqual({});
		expect(webSearchKeys(argonHome).resolve("brave")).toEqual({ key: "test-key", source: "stored" });
		const result = await handlers["webSearch.services"]({}, {} as never);
		expect(result.services[0]).toMatchObject({ id: "brave", configured: true, keySource: "stored" });
		expect(JSON.stringify(result)).not.toContain("test-key");
		expect(refresh).toHaveBeenCalledOnce();
		for (const params of [
			{ service: "unknown", key: "secret" },
			{ service: "brave", key: "  " },
		]) {
			await expect(handlers["webSearch.setKey"](params, {} as never)).rejects.toMatchObject({ code: "bad_request" });
		}
		expect(refresh).toHaveBeenCalledOnce();
		await handlers["webSearch.setKey"]({ service: "brave", key: null }, {} as never);
		expect(webSearchKeys(argonHome).resolve("brave")).toBeUndefined();
		expect(refresh).toHaveBeenCalledTimes(2);
	} finally {
		vi.unstubAllEnvs();
		await rm(argonHome, { recursive: true, force: true });
	}
});

it("refreshes live session feature state through the same path as settings updates", () => {
	const sessions = [{ refreshToolSet: vi.fn() }, { refreshToolSet: vi.fn() }];
	SessionRegistry.prototype.refreshWebSearchFeatures.call({
		sessions: new Map(sessions.map((session, index) => [String(index), session])),
	} as unknown as SessionRegistry);
	for (const session of sessions) expect(session.refreshToolSet).toHaveBeenCalledOnce();
});
