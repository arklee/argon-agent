import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyHostProxyEnv, electronProxyConfig, parsePacProxy, syncDesktopProxy } from "../src/proxy.ts";

let home: string;
beforeEach(async () => {
	home = await mkdtemp(join(tmpdir(), "argon-desktop-proxy-"));
});
afterEach(async () => {
	await rm(home, { recursive: true, force: true });
});

it("parses PAC proxy strings for HTTP and HTTPS and ignores SOCKS or DIRECT", () => {
	expect(parsePacProxy("DIRECT")).toBeUndefined();
	expect(parsePacProxy("DIRECT; PROXY 127.0.0.1:7890")).toBeUndefined();
	expect(parsePacProxy("PROXY 127.0.0.1:7890; DIRECT")).toBe("http://127.0.0.1:7890");
	expect(parsePacProxy("HTTP 127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
	expect(parsePacProxy("HTTPS proxy.example.com:8443; DIRECT")).toBe("https://proxy.example.com:8443");
	expect(parsePacProxy("SOCKS5 127.0.0.1:1080; DIRECT")).toBeUndefined();
	expect(parsePacProxy("SOCKS5 127.0.0.1:1080; PROXY 127.0.0.1:7890")).toBe("http://127.0.0.1:7890");
});

it("builds Electron proxy configs for auto, manual and direct modes", () => {
	expect(electronProxyConfig({ mode: "direct" }, { HTTP_PROXY: "http://127.0.0.1:7890" })).toEqual({
		mode: "direct",
	});
	expect(
		electronProxyConfig({ mode: "manual", url: "http://127.0.0.1:7890", noProxy: "localhost,127.0.0.1" }, {}),
	).toEqual({
		mode: "fixed_servers",
		proxyRules: "http://127.0.0.1:7890",
		proxyBypassRules: "localhost,127.0.0.1",
	});
	expect(electronProxyConfig({ mode: "auto" }, {})).toEqual({ mode: "system" });
	expect(
		electronProxyConfig(
			{ mode: "auto" },
			{ HTTP_PROXY: "http://127.0.0.1:7890", HTTPS_PROXY: "http://127.0.0.1:7891", NO_PROXY: ".local" },
		),
	).toEqual({
		mode: "fixed_servers",
		proxyRules: "http=http://127.0.0.1:7890;https=http://127.0.0.1:7891",
		proxyBypassRules: ".local",
	});
});

it("syncs desktop proxy to Electron session and populates WSLENV on Windows", async () => {
	const setProxy = vi.fn().mockResolvedValue(undefined);
	const resolveProxy = vi.fn().mockResolvedValue("PROXY 127.0.0.1:7890; DIRECT");
	const session = { setProxy, resolveProxy };
	const targetEnv: NodeJS.ProcessEnv = { WSLENV: "CUSTOM_VAR/u" };

	// Auto mode without env vars resolves system proxy via Electron and exports it to WSLENV on Windows
	await syncDesktopProxy({
		home,
		baseEnv: {},
		targetEnv,
		session,
		platform: "win32",
	});
	expect(setProxy).toHaveBeenCalledWith({ mode: "system" });
	expect(targetEnv.ARGON_HOST_HTTP_PROXY).toBe("http://127.0.0.1:7890");
	expect(targetEnv.ARGON_HOST_HTTPS_PROXY).toBe("http://127.0.0.1:7890");
	expect(targetEnv.WSLENV).toBe("CUSTOM_VAR/u:ARGON_HOST_HTTP_PROXY/u:ARGON_HOST_HTTPS_PROXY/u");

	// Manual mode in settings.json overrides system proxy
	await writeFile(
		join(home, "settings.json"),
		JSON.stringify({ proxy: { mode: "manual", url: "http://127.0.0.1:8888", noProxy: "localhost" } }),
	);
	await syncDesktopProxy({
		home,
		baseEnv: {},
		targetEnv,
		session,
		platform: "win32",
	});
	expect(setProxy).toHaveBeenLastCalledWith({
		mode: "fixed_servers",
		proxyRules: "http://127.0.0.1:8888",
		proxyBypassRules: "localhost",
	});
	expect(targetEnv.ARGON_HOST_HTTP_PROXY).toBe("http://127.0.0.1:8888");
	expect(targetEnv.ARGON_HOST_NO_PROXY).toBe("localhost");
	expect(targetEnv.WSLENV).toBe("CUSTOM_VAR/u:ARGON_HOST_HTTP_PROXY/u:ARGON_HOST_HTTPS_PROXY/u:ARGON_HOST_NO_PROXY/u");

	// Direct mode clears ARGON_HOST_* and cleans up WSLENV while keeping user entries
	await syncDesktopProxy({
		home,
		baseEnv: {},
		targetEnv,
		session,
		platform: "win32",
		setting: { mode: "direct" },
	});
	expect(setProxy).toHaveBeenLastCalledWith({ mode: "direct" });
	expect(targetEnv.ARGON_HOST_HTTP_PROXY).toBeUndefined();
	expect(targetEnv.ARGON_HOST_HTTPS_PROXY).toBeUndefined();
	expect(targetEnv.ARGON_HOST_NO_PROXY).toBeUndefined();
	expect(targetEnv.WSLENV).toBe("CUSTOM_VAR/u");

	// Non-Windows does not touch WSLENV
	const linuxEnv: NodeJS.ProcessEnv = {};
	applyHostProxyEnv(linuxEnv, { httpProxy: "http://127.0.0.1:7890" }, "linux");
	expect(linuxEnv.ARGON_HOST_HTTP_PROXY).toBe("http://127.0.0.1:7890");
	expect(linuxEnv.WSLENV).toBeUndefined();
});
