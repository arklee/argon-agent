import type { ExtensionAPI, ToolLoadout } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CODEMODE_WRAPPER_TOOLS } from "../../codemode-registry.ts";
import { READ_ONLY_TOOLS } from "../../permissions.ts";
import type { VmEngine } from "../engine.ts";
import { connecting, hasNamespaceTools, namespaceResolver, pendingServers, toolMetadata } from "../pending.ts";
import {
	collectToolContracts,
	formatToolSdkDeclarations,
	mcpNamespace,
	normalizeGuidelines,
	sanitizeJsIdentifier,
} from "../sdk-declarations.ts";
import { extractToolResult, formatOutcomeToAgentToolResult } from "../tool-bridge.ts";
import type { VmStateMode, VmToolBinding } from "../types.ts";

const ptcInstructions = (stateMode: VmStateMode) =>
	[
		"## Writing code for run_code",
		"",
		stateMode === "scoped-repl"
			? "`run_code` executes erasable TypeScript in a persistent `scoped-repl` Node VM (top-level `const`, `let`, `var`, `function`, and `class` bindings persist across calls and may be re-declared; top-level `return` is not allowed)."
			: "`run_code` executes erasable TypeScript in a fresh session-local Node VM for each call. Variables and globals do not persist across calls. store/load keeps small JSON values for the session. Top-level await is supported; top-level return is not allowed. Completed external tool effects remain.",
		"The declarations below are SDK bindings for this program. Only `run_code` may be called directly.",
		"",
		"Inside the program:",
		"- `ALL_TOOLS` — array of { name, description, guidelines }; look up a full contract with `ALL_TOOLS.find(t => t.name === 'NAME')`.",
		"- Call tools as `await tools.name(args)`. Tool arguments must be lossless JSON.",
		"- A failed tool call rejects with `ToolCallError` (`err.toolName`, `err.message`) — `try/catch` it to handle and continue.",
		"- Independent read-only calls may overlap under `Promise.all`; mutating calls run serially as barriers.",
		"- Show selected values and images with `inspect(...values)`; return values are discarded.",
		"- Passing an unmodified tool result directly to `inspect(result)` displays the tool's formatted text output; inspect `{ ...result }` or a field to view raw structure.",
	].join("\n");

export function buildPtcDescription(loadout: ToolLoadout, stateMode: VmStateMode = "scoped-repl"): string {
	const callable = loadout.callable.filter((t) => !CODEMODE_WRAPPER_TOOLS.has(t.name));
	const sdk = formatToolSdkDeclarations(collectToolContracts(loadout, callable), (name) => loadout.getNamespace(name));
	return `${ptcInstructions(stateMode)}\n\n${sdk}`;
}

export function registerPtcDialect(
	pi: ExtensionAPI,
	engine: VmEngine,
	getStateMode: () => VmStateMode = () => "scoped-repl",
): void {
	pi.registerTool({
		name: "run_code",
		label: "run_code",
		description: ptcInstructions("scoped-repl"),
		promptSnippet: "Run a TypeScript program in the session VM; other tools are called from inside it as SDK bindings",
		exposure: "model-only",
		defaultActive: false,
		executionMode: "sequential",
		reachesTools: () => [],
		parameters: Type.Object({
			code: Type.String({ description: "Erasable TypeScript program body (no top-level return)." }),
			description: Type.String({ description: "Short summary of what the program does." }),
			timeout_ms: Type.Optional(
				Type.Number({ description: "Optional timeout in milliseconds (default 120000, max 600000)." }),
			),
		}),
		prepareLoadout(loadout) {
			const hiddenDeclarations = loadout.declared.map((t) => t.name).filter((name) => name !== "run_code");
			return {
				hiddenDeclarations,
				descriptions: {
					run_code: buildPtcDescription(loadout, getStateMode()) + connecting(pi, true),
				},
			};
		},
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const pending = pendingServers(pi);
			const prefixes = [...pending.keys()]
				.map((namespace) => ({ namespace, prefix: `${sanitizeJsIdentifier(namespace)}__` }))
				.sort((a, b) => b.prefix.length - a.prefix.length);
			// Only names absent from the initial bindings need prefix inference. After discovery
			// prefer the real owner, even when several pending server names share the same prefix.
			const dynamic = (name: string) => {
				const candidate = prefixes.find(({ prefix }) => name.startsWith(prefix) && name.length > prefix.length);
				if (!candidate) return undefined;
				const declared = pi.getAllTools().find((t) => t.name === name)?.namespace;
				if (!declared) return candidate.namespace;
				const owner = mcpNamespace(name, declared);
				return owner && pending.has(owner) && name.startsWith(`${sanitizeJsIdentifier(owner)}__`) ? owner : undefined;
			};
			const timeoutMs = Math.min(Math.max(params.timeout_ms ?? 120_000, 1_000), 600_000);
			const maxToolCalls = Math.max(32, Math.floor((timeoutMs / 60_000) * 1024));
			const metadata = toolMetadata(pi);
			const bindings: VmToolBinding[] = ctx.tools
				.filter((t) => !CODEMODE_WRAPPER_TOOLS.has(t.name))
				.map((t) => ({
					name: t.name,
					exposed: sanitizeJsIdentifier(t.name),
					description: t.description.trim(),
					guidelines: normalizeGuidelines(metadata.get(t.name)?.promptGuidelines),
					readOnly: READ_ONLY_TOOLS.has(t.name) || metadata.get(t.name)?.annotations?.readOnlyHint === true,
				}));

			const allowed = new Set(bindings.map((t) => t.name));
			const outcome = await engine.run({
				dynamicPrefixes: prefixes.map((p) => p.prefix),
				namespaceFor: (name) => (allowed.has(name) ? undefined : dynamic(name)),
				waitForNamespace: namespaceResolver(pi, pending, (ns) => hasNamespaceTools(pi, ctx.tools, ns)),
				onWaiting: (names) => onUpdate?.({ content: [], details: { waitingNamespaces: names } }),
				code: params.code,
				stateMode: getStateMode(),
				stripTypes: true,
				allowTopLevelReturn: false,
				discardReturn: true,
				errorClass: "ToolCallError",
				timeoutMs,
				maxOutputChars: 64_000,
				maxToolCalls,
				maxParallelCalls: 10,
				enforceWriteBarrier: true,
				tools: bindings,
				signal,
				async callTool(name, args, callSignal) {
					callSignal.throwIfAborted();
					if (!allowed.has(name)) {
						if (!dynamic(name) || !ctx.tools.some((t) => t.name === name) || CODEMODE_WRAPPER_TOOLS.has(name))
							throw new Error(`Unknown tool "${name}"`);
					}
					const res = await ctx.executeTool(name, args ?? {}, { signal: callSignal });
					const extracted = extractToolResult(res);
					if (!extracted.ok) throw new Error(extracted.error);
					return extracted.result;
				},
			});

			return formatOutcomeToAgentToolResult(outcome, {
				includeBindings: false,
				emptyText: "(no inspect() output emitted)",
			});
		},
	});
}
