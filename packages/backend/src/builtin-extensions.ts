/**
 * pi's built-in extensions (MCP, codemode, tool_search). The pi CLI loads these by default; the SDK
 * does not, so Argon registers them the same way the CLI does: as `builtin` + `replaceable` inline
 * extensions. That keeps pi's semantics:
 *   - they appear as `builtin:<name>` and can be disabled with `-builtin:<name>` in the `extensions`
 *     setting, exactly like in the CLI;
 *   - a third-party extension registering the same tool/command (e.g. its own `/mcp`) replaces them.
 *
 * The CLI also ships `builtin:llama.cpp` (the llama.cpp provider and /llama). pi does not export it, so
 * it is imported by file from the installed package (the package `exports` map only restricts bare
 * specifiers). If a pi upgrade moves it, Argon logs a warning and runs without it.
 */

import type { McpExposure } from "@argon/shared";
import {
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	type ExtensionContext,
	type ExtensionFactory,
	type InlineExtension,
	type SessionManager,
} from "@earendil-works/pi-coding-agent";
import { applyPatchExtension } from "./apply-patch.ts";
import { createAuthoringSkillExtensions } from "./authoring-skills.ts";
import { createBashInterceptorExtension } from "./bash-interceptor.ts";
import { createBrowserExtension } from "./browser/index.ts";
import { createCompactExtension } from "./codex-compact.ts";
import { createImagegenExtension } from "./codex-imagegen.ts";
import { CODEX_TOOLS_SUPPORTED } from "./codex-support.ts";
import { createWebSearchExtension } from "./codex-web-run.ts";
import { createEditFuzzyExtension } from "./edit-fuzzy.ts";
import { createEditGuardExtension } from "./edit-guard.ts";
import { log } from "./log.ts";
import { piMcp } from "./mcp-config.ts";
import { createReadEnhanceExtension } from "./read-enhance.ts";
import { createReadSupersedeExtension } from "./read-supersede.ts";
import type { ArgonSettingsStore } from "./settings.ts";
import { createTodoExtension } from "./todo.ts";
import type { ResolvedAgentConfig } from "./tool-presets.ts";
import { createTurnRecoveryExtension } from "./turn-recovery.ts";
import { createVmCodemodeExtension, type VmCodemodeHooks } from "./vm-codemode/index.ts";
import { createVmPromptGuardExtension } from "./vm-codemode/prompt-guard.ts";
import { createNativeWebSearchExtension } from "./web-search/index.ts";

async function loadLlamaExtension(): Promise<ExtensionFactory | undefined> {
	try {
		const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
		const module = (await import(new URL("./extensions/llama/index.js", entry).href)) as { default?: unknown };
		if (typeof module.default === "function") return module.default as ExtensionFactory;
		log.warn("builtin:llama.cpp has no default export; skipping it");
	} catch (error) {
		log.warn(`builtin:llama.cpp could not be loaded: ${error instanceof Error ? error.message : error}`);
	}
	return undefined;
}

const llamaExtension = await loadLlamaExtension();

/** Shared by resource discovery and the GUI; omit optional extensions that could not be imported. */
export const BUILTIN_EXTENSION_NAMES = [
	"ask",
	"todo",
	"goal",
	"browser",
	"web-search",
	"subagent",
	"extension-authoring",
	"subagent-authoring",
	"extension-adapting",
	"pet-authoring",
	"apply-patch",
	...(CODEX_TOOLS_SUPPORTED ? ["codex-tools"] : []),
	"bash-interceptor",
	"edit-fuzzy",
	"edit-guard",
	"read-enhance",
	"read-supersede",
	"turn-recovery",
	"codex-compact",
	"codex-web-run",
	"codex-imagegen",
	...(llamaExtension ? ["llama.cpp"] : []),
	"codemode",
	"vm-codemode",
	"tool-search",
	"mcp",
];

export const DEFAULT_DISABLED_BUILTINS: readonly string[] = [
	"bash-interceptor",
	"edit-fuzzy",
	"edit-guard",
	"read-enhance",
	"read-supersede",
	"turn-recovery",
];

export function defaultEnabled(id: string, resourceEnabled: boolean): boolean {
	return id.startsWith("builtin:") && DEFAULT_DISABLED_BUILTINS.includes(id.slice(8)) ? false : resourceEnabled;
}

export function createPreApprovalExtensions(): InlineExtension[] {
	return [
		{ name: "bash-interceptor", factory: createBashInterceptorExtension(), builtin: true, replaceable: true },
		{ name: "edit-guard", factory: createEditGuardExtension(), builtin: true, replaceable: true },
		{ name: "read-enhance", factory: createReadEnhanceExtension(), builtin: true, replaceable: true },
		{ name: "edit-fuzzy", factory: createEditFuzzyExtension(), builtin: true, replaceable: true },
	];
}

const MCP_ENTRY = "argon.mcp_servers";
function sessionServers(manager: Pick<SessionManager, "getEntries">): Record<string, boolean> {
	const entry = manager.getEntries().findLast((e) => e.type === "custom" && e.customType === MCP_ENTRY);
	const servers =
		entry?.type === "custom" ? (entry.data as { servers?: Record<string, boolean> } | null)?.servers : undefined;
	return Object.fromEntries(Object.entries(servers ?? {}).filter(([, value]) => typeof value === "boolean"));
}
/**
 * Per-session MCP enable/disable (decisions D16): the `argon.mcp_servers` session entry, then the
 * project's private defaults, override each server's `enabled`. Servers from mcp.json go through pi's
 * `loadConfig` / `updateConfig`; servers extensions register go through the two hooks Argon's patch adds
 * (pi has no file to save their changes to).
 */
export function sessionMcpOptions(
	agentDir: string,
	manager: SessionManager,
	settings: ArgonSettingsStore,
	forkState?: Record<string, { enabled: boolean; exposure: McpExposure }>,
) {
	const overrides = (cwd: string) => ({ ...settings.getProject(cwd).mcpServers, ...sessionServers(manager) });
	const remember = (name: string, enabled: boolean) =>
		manager.appendCustomEntry(MCP_ENTRY, { servers: { ...sessionServers(manager), [name]: enabled } });
	return {
		loadConfig(ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted" | "sessionManager">) {
			const config = piMcp().loadMcpConfig({ agentDir, cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() });
			const enabled = overrides(ctx.cwd);
			for (const { name, config: server } of config.servers) {
				if (Object.hasOwn(enabled, name)) server.enabled = enabled[name];
				if (forkState?.[name]) Object.assign(server, forkState[name]);
			}
			return config;
		},
		updateConfig(entry, patch) {
			if (patch.enabled !== undefined) remember(entry.name, patch.enabled);
			if (patch.exposure !== undefined)
				piMcp().updateMcpServerConfig(
					entry.override ?? entry.source,
					entry.name,
					{ exposure: patch.exposure },
					{ override: entry.override !== undefined },
				);
		},
		registeredServerConfig(name, config) {
			const enabled = overrides(manager.getCwd());
			const configured = Object.hasOwn(enabled, name) ? { ...config, enabled: enabled[name] } : config;
			return forkState?.[name] ? { ...configured, ...forkState[name] } : configured;
		},
		updateRegisteredConfig(entry, patch) {
			// Exposure changes of registered servers last for this runtime, as in pi.
			if (patch.enabled !== undefined) remember(entry.name, patch.enabled);
		},
	} satisfies NonNullable<Parameters<typeof createMcpExtension>[0]>;
}
export function createBuiltinExtensions(
	settings: ArgonSettingsStore,
	codemodeMode: () => ResolvedAgentConfig["codemodeMode"],
	mcpOptions: Parameters<typeof createMcpExtension>[0] = {},
	featureEnabled: (id: string) => boolean = () => false,
	agentMode: () => string = () => "classic",
	vmCodemodeHooks?: VmCodemodeHooks,
	vmStateMode: () => ResolvedAgentConfig["vmStateMode"] = () => undefined,
): InlineExtension[] {
	return [
		...createAuthoringSkillExtensions(() => settings.get().subagents ?? {}),
		createTodoExtension(),
		createBrowserExtension(settings.argonHome, () => settings.get().browser),
		{
			name: "web-search",
			factory: createNativeWebSearchExtension(settings, featureEnabled),
			builtin: true,
			replaceable: true,
		},
		{ name: "apply-patch", factory: applyPatchExtension, builtin: true, replaceable: true },
		{ name: "read-supersede", factory: createReadSupersedeExtension(), builtin: true, replaceable: true },
		{ name: "turn-recovery", factory: createTurnRecoveryExtension(), builtin: true, replaceable: true },
		{
			name: "codex-compact",
			factory: createCompactExtension(settings, featureEnabled),
			builtin: true,
			replaceable: true,
		},
		{
			name: "codex-web-run",
			factory: createWebSearchExtension(settings, featureEnabled),
			builtin: true,
			replaceable: true,
		},
		{
			name: "codex-imagegen",
			factory: createImagegenExtension(settings, featureEnabled),
			builtin: true,
			replaceable: true,
		},
		// Same order and flags as pi's builtInExtensions (dist/extensions/index.js).
		...(llamaExtension ? [{ name: "llama.cpp", factory: llamaExtension, builtin: true } as InlineExtension] : []),
		{
			name: "codemode",
			factory: createCodemodeExtension({
				get mode() {
					return codemodeMode();
				},
			}),
			replaceable: true,
			builtin: true,
		},
		createVmCodemodeExtension(agentMode, vmCodemodeHooks, vmStateMode),
		{ name: "tool-search", factory: createToolSearchExtension(), replaceable: true, builtin: true },
		// Never open a browser on the backend machine (it may be remote): sign-in URLs go to the client
		// as an `oauth` interaction (see mcp-bridge.ts).
		{
			name: "mcp",
			factory: createMcpExtension({ ...mcpOptions, openUrl: () => {} }),
			replaceable: true,
			builtin: true,
		},
		// Must follow codemode and MCP: both write pi-specific guidance that VM modes replace.
		createVmPromptGuardExtension(),
	];
}
