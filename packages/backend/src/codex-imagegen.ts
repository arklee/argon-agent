/** D18: keep the vendored factory intact; drop its upstream TUI menu in favor of Argon settings. */
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import upstreamFactory from "../vendor/codex-imagegen/src/codex-imagegen.ts";
import { setImagegenSettingsSource } from "../vendor/codex-imagegen/src/settings.ts";
import type { ArgonSettingsStore } from "./settings.ts";

type Settings = Pick<ArgonSettingsStore, "get">;
export function createImagegenExtension(
	_settings: Settings,
	featureEnabled: (id: string) => boolean = () => false,
): ExtensionFactory {
	setImagegenSettingsSource(() => ({
		// Policy is per session; upstream must not add a second live settings guard.
		toolEnabled: true,
		transparentBackground: false,
	}));
	return async (pi) => {
		let registered = false;
		const registerTool: ExtensionAPI["registerTool"] = (tool) => {
			if (tool.name !== "codex_imagegen") return pi.registerTool(tool);
			// Upstream re-registers to change exposure during session_start; keep our fixed declaration.
			if (registered) return;
			registered = true;
			pi.registerTool({
				...tool,
				exposure: "direct",
				defaultActive: false,
				async execute(id, args, signal, update, ctx) {
					if (!featureEnabled("codex-imagegen"))
						throw new Error("Image generation is disabled for this model in Argon settings.");
					return tool.execute(id, args, signal, update, ctx);
				},
			});
		};
		const registerCommand: ExtensionAPI["registerCommand"] = (name, options) => {
			if (name !== "codex-imagegen") pi.registerCommand(name, options);
		};
		await upstreamFactory(
			new Proxy(pi, {
				get(target, key, receiver) {
					if (key === "registerTool") return registerTool;
					if (key === "registerCommand") return registerCommand;
					return Reflect.get(target, key, receiver);
				},
			}),
		);
	};
}
