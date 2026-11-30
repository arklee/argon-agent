import type { ProxySetting } from "@argon/shared";
import type { ProxyConfig } from "electron";
import { normalizeHttpProxyUrl, parseProxySetting, readProxySetting } from "../../backend/src/proxy-setting.ts";

export interface DesktopProxySession {
	setProxy(config: ProxyConfig): Promise<void>;
	resolveProxy(url: string): Promise<string>;
}

export interface HostProxyValues {
	httpProxy?: string;
	httpsProxy?: string;
	noProxy?: string;
}

const WSL_PROXY_KEYS = ["ARGON_HOST_HTTP_PROXY", "ARGON_HOST_HTTPS_PROXY", "ARGON_HOST_NO_PROXY"] as const;

/** Parse Chromium's PAC string (e.g. "PROXY 127.0.0.1:7890; DIRECT") into an HTTP(S) proxy URL. */
export function parsePacProxy(pac: string | undefined): string | undefined {
	if (!pac) return undefined;
	for (const raw of pac.split(";")) {
		const entry = raw.trim();
		if (!entry) continue;
		if (/^DIRECT$/i.test(entry)) return undefined;
		const match = entry.match(/^(PROXY|HTTP|HTTPS)\s+([^\s;]+)$/i);
		if (!match) continue;
		const scheme = match[1]!.toUpperCase() === "HTTPS" ? "https" : "http";
		const normalized = normalizeHttpProxyUrl(`${scheme}://${match[2]!}`);
		if (normalized) return normalized;
	}
	return undefined;
}

export function electronProxyConfig(setting: ProxySetting, baseEnv: NodeJS.ProcessEnv): ProxyConfig {
	if (setting.mode === "direct") return { mode: "direct" };
	if (setting.mode === "manual") {
		const url = normalizeHttpProxyUrl(setting.url);
		if (!url) return { mode: "direct" };
		const bypass = setting.noProxy?.trim();
		return {
			mode: "fixed_servers",
			proxyRules: url,
			...(bypass ? { proxyBypassRules: bypass } : {}),
		};
	}

	const httpProxy = normalizeHttpProxyUrl(baseEnv.http_proxy ?? baseEnv.HTTP_PROXY);
	const httpsProxy = normalizeHttpProxyUrl(baseEnv.https_proxy ?? baseEnv.HTTPS_PROXY);
	const bypass = (baseEnv.no_proxy ?? baseEnv.NO_PROXY)?.trim();
	if (httpProxy || httpsProxy) {
		const proxyRules =
			httpProxy && httpsProxy && httpProxy !== httpsProxy
				? `http=${httpProxy};https=${httpsProxy}`
				: (httpsProxy ?? httpProxy)!;
		return {
			mode: "fixed_servers",
			proxyRules,
			...(bypass ? { proxyBypassRules: bypass } : {}),
		};
	}
	return { mode: "system" };
}

/**
 * Populate `ARGON_HOST_*` on the desktop's environment object (shared with the local embedded backend
 * and WSL subprocesses; OpenSSH never forwards these to remote SSH hosts). On Windows, also register
 * them in `WSLENV` with `/u` so `wsl.exe` passes them into WSL's `argon start`.
 */
export function applyHostProxyEnv(
	targetEnv: NodeJS.ProcessEnv,
	values: HostProxyValues,
	platform: NodeJS.Platform = process.platform,
): void {
	const entries: Record<(typeof WSL_PROXY_KEYS)[number], string | undefined> = {
		ARGON_HOST_HTTP_PROXY: values.httpProxy,
		ARGON_HOST_HTTPS_PROXY: values.httpsProxy,
		ARGON_HOST_NO_PROXY: values.noProxy,
	};
	for (const key of WSL_PROXY_KEYS) {
		const value = entries[key];
		if (value) targetEnv[key] = value;
		else delete targetEnv[key];
	}
	if (platform === "win32") {
		const existing = (targetEnv.WSLENV ?? "")
			.split(":")
			.map((item) => item.trim())
			.filter((item) => item && !WSL_PROXY_KEYS.some((key) => item === key || item.startsWith(`${key}/`)));
		for (const key of WSL_PROXY_KEYS) {
			if (entries[key]) existing.push(`${key}/u`);
		}
		if (existing.length > 0) targetEnv.WSLENV = existing.join(":");
		else delete targetEnv.WSLENV;
	}
}

export async function syncDesktopProxy(options: {
	home: string;
	baseEnv: NodeJS.ProcessEnv;
	targetEnv: NodeJS.ProcessEnv;
	session?: DesktopProxySession;
	platform?: NodeJS.Platform;
	setting?: unknown;
}): Promise<HostProxyValues> {
	const setting = parseProxySetting(options.setting) ?? (await readProxySetting(options.home));
	const config = electronProxyConfig(setting, options.baseEnv);
	await options.session?.setProxy(config).catch(() => {});

	let values: HostProxyValues = {};
	if (setting.mode === "manual") {
		const url = normalizeHttpProxyUrl(setting.url);
		const noProxy = setting.noProxy?.trim() || undefined;
		values = { ...(url ? { httpProxy: url, httpsProxy: url } : {}), ...(noProxy ? { noProxy } : {}) };
	} else if (setting.mode === "auto") {
		const envHttp = normalizeHttpProxyUrl(options.baseEnv.http_proxy ?? options.baseEnv.HTTP_PROXY);
		const envHttps = normalizeHttpProxyUrl(options.baseEnv.https_proxy ?? options.baseEnv.HTTPS_PROXY);
		const envNoProxy = (options.baseEnv.no_proxy ?? options.baseEnv.NO_PROXY)?.trim() || undefined;
		if (envHttp || envHttps) {
			values = {
				httpProxy: envHttp ?? envHttps,
				httpsProxy: envHttps ?? envHttp,
				...(envNoProxy ? { noProxy: envNoProxy } : {}),
			};
		} else if (options.session) {
			const [httpsPac, httpPac] = await Promise.all([
				options.session.resolveProxy("https://github.com").catch(() => "DIRECT"),
				options.session.resolveProxy("http://github.com").catch(() => "DIRECT"),
			]);
			const sysHttps = parsePacProxy(httpsPac);
			const sysHttp = parsePacProxy(httpPac);
			const httpProxy = sysHttp ?? sysHttps;
			const httpsProxy = sysHttps ?? sysHttp;
			values = {
				...(httpProxy ? { httpProxy } : {}),
				...(httpsProxy ? { httpsProxy } : {}),
				...(envNoProxy ? { noProxy: envNoProxy } : {}),
			};
		}
	}

	applyHostProxyEnv(options.targetEnv, values, options.platform);
	return values;
}
