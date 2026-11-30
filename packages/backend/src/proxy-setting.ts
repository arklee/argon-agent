import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProxySetting, ProxyStatus } from "@argon/shared";

export const DEFAULT_PROXY_SETTING: ProxySetting = { mode: "auto" };

export interface InitialProxyEnv {
	httpProxy?: string;
	httpsProxy?: string;
	noProxy?: string;
	allProxy?: string;
	hostHttpProxy?: string;
	hostHttpsProxy?: string;
	hostNoProxy?: string;
}

export interface EffectiveProxy {
	httpProxy?: string;
	httpsProxy?: string;
	noProxy?: string;
	allProxy?: string;
	status: ProxyStatus;
}

/**
 * Normalize an HTTP/HTTPS proxy URL (accepting schemeless `host:port` as `http://host:port`).
 * Returns undefined for empty strings, non-HTTP(S) schemes (such as socks5://), or URLs with paths/queries.
 */
export function normalizeHttpProxyUrl(raw: unknown): string | undefined {
	if (typeof raw !== "string" || /[\0\r\n]/.test(raw)) return undefined;
	const trimmed = raw.trim();
	if (!trimmed || /\s/.test(trimmed) || trimmed.length > 4096) return undefined;
	const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
	const withScheme = hasScheme ? trimmed : `http://${trimmed}`;
	try {
		const parsed = new URL(withScheme);
		if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) return undefined;
		if (parsed.pathname !== "/" || parsed.search || parsed.hash) return undefined;
		return parsed.href.replace(/\/$/, "");
	} catch {
		return undefined;
	}
}

export function redactProxyUrl(url: string): string {
	try {
		const parsed = new URL(url);
		if (parsed.password) parsed.password = "***";
		return parsed.href.replace(/\/$/, "");
	} catch {
		return url;
	}
}

/** Shared by settings validation and the pre-bootstrap desktop reader; no pi or undici imports. */
export function parseProxySetting(value: unknown): ProxySetting | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const { mode, url, noProxy } = value as Record<string, unknown>;
	if (mode !== "auto" && mode !== "direct" && mode !== "manual") return undefined;

	let normalizedUrl: string | undefined;
	if (url !== undefined && url !== "") {
		normalizedUrl = normalizeHttpProxyUrl(url);
		if (!normalizedUrl) return undefined;
	}

	let normalizedNoProxy: string | undefined;
	if (noProxy !== undefined && noProxy !== "") {
		if (typeof noProxy !== "string" || /[\0\r\n]/.test(noProxy) || noProxy.length > 4096) return undefined;
		const trimmed = noProxy.trim();
		if (trimmed) normalizedNoProxy = trimmed;
	}

	return {
		mode,
		...(normalizedUrl ? { url: normalizedUrl } : {}),
		...(normalizedNoProxy ? { noProxy: normalizedNoProxy } : {}),
	};
}

export async function readProxySetting(home: string): Promise<ProxySetting> {
	try {
		const data = JSON.parse((await readFile(join(home, "settings.json"), "utf8")).replace(/^\uFEFF/, ""));
		return parseProxySetting(data?.proxy) ?? { ...DEFAULT_PROXY_SETTING };
	} catch {
		return { ...DEFAULT_PROXY_SETTING };
	}
}

export function captureProxyEnv(env: NodeJS.ProcessEnv = process.env): InitialProxyEnv {
	return {
		httpProxy: env.http_proxy ?? env.HTTP_PROXY,
		httpsProxy: env.https_proxy ?? env.HTTPS_PROXY,
		noProxy: env.no_proxy ?? env.NO_PROXY,
		allProxy: env.all_proxy ?? env.ALL_PROXY,
		hostHttpProxy: env.ARGON_HOST_HTTP_PROXY,
		hostHttpsProxy: env.ARGON_HOST_HTTPS_PROXY,
		hostNoProxy: env.ARGON_HOST_NO_PROXY,
	};
}

export function resolveEffectiveProxy(
	setting: ProxySetting | undefined = DEFAULT_PROXY_SETTING,
	initial: InitialProxyEnv = {},
): EffectiveProxy {
	const mode = setting?.mode ?? "auto";
	if (mode === "direct") {
		return { status: { source: "none" } };
	}
	if (mode === "manual") {
		const url = normalizeHttpProxyUrl(setting?.url);
		const noProxy = setting?.noProxy?.trim() || undefined;
		if (!url) {
			return {
				...(noProxy ? { noProxy } : {}),
				status: { source: "none", ...(noProxy ? { effectiveNoProxy: noProxy } : {}) },
			};
		}
		return {
			httpProxy: url,
			httpsProxy: url,
			...(noProxy ? { noProxy } : {}),
			allProxy: url,
			status: {
				source: "manual",
				effectiveUrl: redactProxyUrl(url),
				...(noProxy ? { effectiveNoProxy: noProxy } : {}),
			},
		};
	}

	const ownHttp = normalizeHttpProxyUrl(initial.httpProxy);
	const ownHttps = normalizeHttpProxyUrl(initial.httpsProxy);
	const ownNoProxy = initial.noProxy?.trim() || undefined;
	if (ownHttp || ownHttps) {
		const httpProxy = (ownHttp ?? ownHttps)!;
		const httpsProxy = (ownHttps ?? ownHttp)!;
		return {
			httpProxy,
			httpsProxy,
			...(ownNoProxy ? { noProxy: ownNoProxy } : {}),
			...(initial.allProxy ? { allProxy: initial.allProxy } : {}),
			status: {
				source: "environment",
				effectiveUrl: redactProxyUrl(httpsProxy),
				...(ownNoProxy ? { effectiveNoProxy: ownNoProxy } : {}),
			},
		};
	}

	const hostHttp = normalizeHttpProxyUrl(initial.hostHttpProxy);
	const hostHttps = normalizeHttpProxyUrl(initial.hostHttpsProxy);
	if (hostHttp || hostHttps) {
		const httpProxy = (hostHttp ?? hostHttps)!;
		const httpsProxy = (hostHttps ?? hostHttp)!;
		const noProxy = ownNoProxy ?? (initial.hostNoProxy?.trim() || undefined);
		return {
			httpProxy,
			httpsProxy,
			...(noProxy ? { noProxy } : {}),
			status: {
				source: "host",
				effectiveUrl: redactProxyUrl(httpsProxy),
				...(noProxy ? { effectiveNoProxy: noProxy } : {}),
			},
		};
	}

	return {
		...(ownNoProxy ? { noProxy: ownNoProxy } : {}),
		...(initial.allProxy ? { allProxy: initial.allProxy } : {}),
		status: {
			source: "none",
			...(ownNoProxy ? { effectiveNoProxy: ownNoProxy } : {}),
		},
	};
}

function setPair(env: NodeJS.ProcessEnv, upper: string, lower: string, value: string | undefined): void {
	if (value) {
		env[upper] = value;
		env[lower] = value;
	} else {
		delete env[upper];
		delete env[lower];
	}
}

export function applyProxyEnv(
	env: NodeJS.ProcessEnv,
	setting: ProxySetting | undefined,
	initial: InitialProxyEnv,
): EffectiveProxy {
	const effective = resolveEffectiveProxy(setting, initial);
	setPair(env, "HTTP_PROXY", "http_proxy", effective.httpProxy);
	setPair(env, "HTTPS_PROXY", "https_proxy", effective.httpsProxy);
	setPair(env, "NO_PROXY", "no_proxy", effective.noProxy);
	setPair(env, "ALL_PROXY", "all_proxy", effective.allProxy);
	return effective;
}
