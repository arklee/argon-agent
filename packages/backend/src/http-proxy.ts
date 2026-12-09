/**
 * Route this process's fetch through the environment's proxy policy (ArgonSettings.proxy or
 * HTTP(S)_PROXY / NO_PROXY), as the pi CLI does in main.js (`configureHttpDispatcher`, not exported
 * by the SDK). Without it Node's fetch ignores proxy environment variables, so model requests and
 * Magpie's Bun download fail behind a proxy.
 * Keep the options in step with pi's core/http-dispatcher.js when upgrading pi.
 */
import { EventEmitter } from "node:events";
import type { ProxySetting, ProxyStatus } from "@argon/shared";
import * as undici from "undici";
import {
	applyProxyEnv,
	captureProxyEnv,
	DEFAULT_PROXY_SETTING,
	type InitialProxyEnv,
	resolveEffectiveProxy,
} from "./proxy-setting.ts";

const HTTP_IDLE_TIMEOUT_MS = 300_000;
// Node's 250ms default can terminate valid connection attempts on high-latency routes.
const AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS = 2_000;

// Undici can emit an internal Client "error" while terminating a mid-stream fetch body; the body
// stream still rejects. The listener only keeps EventEmitter from treating it as unhandled.
function quiet<T>(dispatcher: T): T {
	if (dispatcher instanceof EventEmitter) EventEmitter.prototype.on.call(dispatcher, "error", () => {});
	return dispatcher;
}

const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";

let initialEnv: InitialProxyEnv | undefined;
let currentSetting: ProxySetting = { ...DEFAULT_PROXY_SETTING };
let currentStatus: ProxyStatus | undefined;
let currentDispatcher: undici.Dispatcher | undefined;

export function configureHttpDispatcher(setting?: ProxySetting): ProxyStatus {
	initialEnv ??= captureProxyEnv(process.env);
	if (setting) currentSetting = { ...setting };
	const effective = applyProxyEnv(process.env, currentSetting, initialEnv);
	currentStatus = effective.status;

	// Bun's native fetch reads HTTP(S)_PROXY / NO_PROXY from process.env directly,
	// whereas undici.getGlobalDispatcher().close() / undici.install() fail under Bun.
	if (!isBun) {
		const client = (origin: string | URL, options: undici.Client.Options) => quiet(new undici.Client(origin, options));
		const next = quiet(
			new undici.EnvHttpProxyAgent({
				httpProxy: effective.httpProxy,
				httpsProxy: effective.httpsProxy,
				noProxy: currentSetting.mode === "direct" ? "*" : effective.noProxy,
				allowH2: false,
				// Keep HTTP origins on CONNECT tunnels, as pi does.
				proxyTunnel: true,
				bodyTimeout: HTTP_IDLE_TIMEOUT_MS,
				headersTimeout: HTTP_IDLE_TIMEOUT_MS,
				connect: { autoSelectFamilyAttemptTimeout: AUTO_SELECT_FAMILY_ATTEMPT_TIMEOUT_MS },
				clientFactory: client,
				factory: (origin, options) => {
					const opts = options as undici.Pool.Options;
					return opts.connections === 1
						? client(origin, opts)
						: quiet(new undici.Pool(origin, { ...opts, factory: client }));
				},
			}),
		);
		const previous = currentDispatcher;
		currentDispatcher = next;
		undici.setGlobalDispatcher(next);
		// Keep fetch and the dispatcher on the same undici implementation (pi does the same: Node's
		// bundled fetch can otherwise skip decompressing responses read through npm undici).
		undici.install?.();
		void previous?.close().catch(() => {});
	}

	if (setting) {
		(process as NodeJS.Process & { parentPort?: { postMessage(message: unknown): void } }).parentPort?.postMessage({
			type: "proxy-changed",
			proxy: currentSetting,
		});
	}
	return currentStatus;
}

export function getProxyStatus(): ProxyStatus {
	if (currentStatus) return structuredClone(currentStatus);
	return resolveEffectiveProxy(currentSetting, initialEnv ?? captureProxyEnv(process.env)).status;
}
