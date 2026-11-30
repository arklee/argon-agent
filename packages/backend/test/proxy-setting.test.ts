import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	applyProxyEnv,
	captureProxyEnv,
	normalizeHttpProxyUrl,
	parseProxySetting,
	readProxySetting,
	resolveEffectiveProxy,
} from "../src/proxy-setting.ts";
import { ArgonSettingsStore } from "../src/settings.ts";

let home: string;
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "argon-proxy-"));
});
afterEach(async () => {
	await rm(home, { recursive: true, force: true });
});

it("normalizes HTTP/HTTPS proxy URLs and rejects unsupported schemes or paths", () => {
	expect(normalizeHttpProxyUrl("http://127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
	expect(normalizeHttpProxyUrl("https://proxy.example.com:8443/")).toBe("https://proxy.example.com:8443");
	expect(normalizeHttpProxyUrl("127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
	expect(normalizeHttpProxyUrl("http://user:pass@127.0.0.1:7890")).toBe("http://user:pass@127.0.0.1:7890");
	expect(normalizeHttpProxyUrl("http://[::1]:7890")).toBe("http://[::1]:7890");

	expect(normalizeHttpProxyUrl("")).toBeUndefined();
	expect(normalizeHttpProxyUrl("socks5://127.0.0.1:1080")).toBeUndefined();
	expect(normalizeHttpProxyUrl("socks://127.0.0.1:1080")).toBeUndefined();
	expect(normalizeHttpProxyUrl("http://127.0.0.1:7890/path")).toBeUndefined();
	expect(normalizeHttpProxyUrl("http://127.0.0.1:7890?a=1")).toBeUndefined();
	expect(normalizeHttpProxyUrl("http://127.0.0.1:7890#frag")).toBeUndefined();
	expect(normalizeHttpProxyUrl("http://127.0.0.1:7890\n")).toBeUndefined();
});

it("resolves effective proxy across auto, manual and direct modes with WSL host fallback", () => {
	// Own environment variables win over host-inherited proxy in auto mode, with password redacted in status
	const fromOwn = resolveEffectiveProxy(
		{ mode: "auto" },
		{
			httpProxy: "http://user:secret@10.0.0.1:8080",
			noProxy: "localhost,127.0.0.1",
			hostHttpProxy: "http://172.16.0.1:7890",
		},
	);
	expect(fromOwn).toEqual({
		httpProxy: "http://user:secret@10.0.0.1:8080",
		httpsProxy: "http://user:secret@10.0.0.1:8080",
		noProxy: "localhost,127.0.0.1",
		status: {
			source: "environment",
			effectiveUrl: "http://user:***@10.0.0.1:8080",
			effectiveNoProxy: "localhost,127.0.0.1",
		},
	});

	// Falls back to host-inherited proxy (WSL) when own environment has no HTTP(S)_PROXY
	const fromHost = resolveEffectiveProxy(
		{ mode: "auto" },
		{
			hostHttpProxy: "http://127.0.0.1:7890",
			hostNoProxy: "localhost",
		},
	);
	expect(fromHost).toEqual({
		httpProxy: "http://127.0.0.1:7890",
		httpsProxy: "http://127.0.0.1:7890",
		noProxy: "localhost",
		status: {
			source: "host",
			effectiveUrl: "http://127.0.0.1:7890",
			effectiveNoProxy: "localhost",
		},
	});

	// Manual mode overrides environment and host
	const manual = resolveEffectiveProxy(
		{ mode: "manual", url: "127.0.0.1:8888", noProxy: ".internal" },
		{ httpProxy: "http://127.0.0.1:7890" },
	);
	expect(manual).toEqual({
		httpProxy: "http://127.0.0.1:8888",
		httpsProxy: "http://127.0.0.1:8888",
		noProxy: ".internal",
		allProxy: "http://127.0.0.1:8888",
		status: {
			source: "manual",
			effectiveUrl: "http://127.0.0.1:8888",
			effectiveNoProxy: ".internal",
		},
	});

	// Direct mode clears all proxies
	const direct = resolveEffectiveProxy(
		{ mode: "direct" },
		{ httpProxy: "http://127.0.0.1:7890", noProxy: "localhost" },
	);
	expect(direct).toEqual({
		status: { source: "none" },
	});
});

it("mutates and restores process environment variables across mode transitions", () => {
	const env: NodeJS.ProcessEnv = {
		HTTP_PROXY: "http://127.0.0.1:7890",
		NO_PROXY: "localhost",
		ALL_PROXY: "http://127.0.0.1:7890",
	};
	const initial = captureProxyEnv(env);

	applyProxyEnv(env, { mode: "direct" }, initial);
	expect(env.HTTP_PROXY).toBeUndefined();
	expect(env.http_proxy).toBeUndefined();
	expect(env.HTTPS_PROXY).toBeUndefined();
	expect(env.NO_PROXY).toBeUndefined();
	expect(env.ALL_PROXY).toBeUndefined();

	applyProxyEnv(env, { mode: "manual", url: "http://127.0.0.1:9090", noProxy: "10.0.0.0/8" }, initial);
	expect(env.HTTP_PROXY).toBe("http://127.0.0.1:9090");
	expect(env.http_proxy).toBe("http://127.0.0.1:9090");
	expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:9090");
	expect(env.https_proxy).toBe("http://127.0.0.1:9090");
	expect(env.NO_PROXY).toBe("10.0.0.0/8");
	expect(env.no_proxy).toBe("10.0.0.0/8");
	expect(env.ALL_PROXY).toBe("http://127.0.0.1:9090");

	applyProxyEnv(env, { mode: "auto" }, initial);
	expect(env.HTTP_PROXY).toBe("http://127.0.0.1:7890");
	expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
	expect(env.NO_PROXY).toBe("localhost");
	expect(env.ALL_PROXY).toBe("http://127.0.0.1:7890");
});

it("persists and validates proxy settings in ArgonSettingsStore", async () => {
	const store = new ArgonSettingsStore(home);
	await store.load();
	expect(store.get().proxy).toEqual({ mode: "auto" });

	await store.update({ proxy: { mode: "manual", url: "127.0.0.1:7890", noProxy: " localhost , 127.0.0.1 " } });
	expect(store.get().proxy).toEqual({
		mode: "manual",
		url: "http://127.0.0.1:7890",
		noProxy: "localhost , 127.0.0.1",
	});
	expect(await readProxySetting(home)).toEqual({
		mode: "manual",
		url: "http://127.0.0.1:7890",
		noProxy: "localhost , 127.0.0.1",
	});

	await store.update({ proxy: { mode: "direct", url: "http://127.0.0.1:7890" } });
	expect(store.get().proxy).toEqual({ mode: "direct", url: "http://127.0.0.1:7890" });

	await expect(store.update({ proxy: { mode: "manual", url: "socks5://127.0.0.1:1080" } })).rejects.toThrow(
		"Invalid proxy setting",
	);

	// Corrupt settings file falls back to auto
	await writeFile(join(home, "settings.json"), '{"proxy":{"mode":"manual","url":"socks5://127.0.0.1:1080"}}');
	await store.load();
	expect(store.get().proxy).toEqual({ mode: "auto" });
	expect(parseProxySetting({ mode: "wrong" })).toBeUndefined();
});
