import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { resolveCodexToolProvider } from "../vendor/codex-web-run/src/codex-runtime/resolve.ts";
import { WEB_SEARCH_PARAMETERS } from "../vendor/codex-web-run/src/contract.ts";
import { executeCodexWebSearch } from "../vendor/codex-web-run/src/execute.ts";
import type { ArgonSettingsStore } from "./settings.ts";

type Settings = Pick<ArgonSettingsStore, "get">;
export function createWebSearchExtension(
	_settings: Settings,
	featureEnabled: (id: string) => boolean = () => false,
): ExtensionFactory {
	return (pi) => {
		const lifetime = new AbortController();
		pi.registerTool({
			name: "web_run",
			label: "web_run",
			description: "Search the web, open pages, follow links and find text in pages.",
			promptGuidelines: [
				"Use web_run for web research. Pass returned ref_ids to open, click and find. Cite source URLs as Markdown links, never internal ref_ids.",
			],
			parameters: WEB_SEARCH_PARAMETERS,
			exposure: "direct",
			defaultActive: false,
			async execute(_id, params, signal, _onUpdate, ctx) {
				if (!featureEnabled("codex-web-run")) throw new Error("Web search is disabled in Argon settings.");
				const combined = AbortSignal.any([lifetime.signal, AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]);
				combined.throwIfAborted();
				// Select Argon's Codex login even when the conversation uses another provider or proxy.
				const authContext = new Proxy(ctx, {
					get(target, key, receiver) {
						return key === "model" ? undefined : Reflect.get(target, key, receiver);
					},
				}) as ExtensionContext;
				const result = await executeCodexWebSearch(params as Record<string, unknown>, ctx, combined, {
					model: "gpt-6-luna",
					resolveProvider: () => resolveCodexToolProvider(authContext),
				});
				return { content: [{ type: "text", text: result.text }], details: { webRun: result.details } };
			},
		});
		pi.on("session_shutdown", async () => {
			lifetime.abort();
		});
	};
}
