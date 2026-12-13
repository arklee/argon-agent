import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ToolLoadout } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CODEMODE_WRAPPER_TOOLS } from "../../codemode-registry.ts";
import type { VmEngine } from "../engine.ts";
import { connecting, hasNamespaceTools, namespaceResolver, pendingServers, toolMetadata } from "../pending.ts";
import {
	collectToolContracts,
	formatCodexToolSummary,
	mcpNamespace,
	normalizeGuidelines,
	sanitizeJsIdentifier,
} from "../sdk-declarations.ts";
import { extractToolResult, formatOutcomeToAgentToolResult } from "../tool-bridge.ts";
import type { VmStateMode, VmToolBinding } from "../types.ts";

const codexInstructions = (stateMode: VmStateMode) =>
	[
		stateMode === "scoped-repl"
			? "Execute JavaScript or erasable TypeScript in a persistent session-local VM (`scoped-repl`). Top-level `const`, `let`, `var`, `function`, and `class` bindings persist across `exec` calls and can be re-declared."
			: "Execute JavaScript or erasable TypeScript in a fresh session-local VM for each exec call. Variables, globals, and store/load state do not persist across exec calls. wait resumes the same running cell without resetting its state. Completed external tool effects remain.",
		"",
		"Globals:",
		"- `ALL_TOOLS` — array of { name, description, guidelines }; look up a full contract with `ALL_TOOLS.find(t => t.name === 'NAME')`.",
		"- `tools.<name>(args)` — call an available tool asynchronously (`await tools.read({ path: 'README.md' })`).",
		"- `tools.mcp__<server>(req?)` — folded MCP server binding: call `()` to list tools, `({ tool })` for schema, `({ tool, args })` to invoke.",
		"- `text(value)` / `image(value)` / `content(blocks)` / `console.log(...)` — emit output.",
		"- `store(key, value)` / `load(key)` — store/load small JSON state in the current VM environment.",
		"- `exit()` — finish the cell early.",
		"- `yield_time_ms` — optionally yield control after N ms. Resume the returned `cell_id` with `wait`; new tool calls queue until then.",
	].join("\n");

interface McpServerGroup {
	serverName: string;
	exposed: string;
	tools: Map<string, AgentTool>;
}

export function buildCodexBindings(
	callableTools: readonly AgentTool[],
	getNamespace: ToolLoadout["getNamespace"],
): {
	bindings: VmToolBinding[];
	mcpServers: Map<string, McpServerGroup>;
	directTools: Map<string, AgentTool>;
} {
	const mcpServers = new Map<string, McpServerGroup>();
	const directTools = new Map<string, AgentTool>();
	const bindings: VmToolBinding[] = [];

	for (const tool of callableTools) {
		if (CODEMODE_WRAPPER_TOOLS.has(tool.name)) continue;
		const serverName = mcpNamespace(tool.name, getNamespace(tool.name));

		if (serverName) {
			let group = mcpServers.get(serverName);
			if (!group) {
				group = {
					serverName,
					exposed: sanitizeJsIdentifier(serverName),
					tools: new Map(),
				};
				mcpServers.set(serverName, group);
			}
			const shortName = tool.name.startsWith(`${serverName}__`) ? tool.name.slice(serverName.length + 2) : tool.name;
			group.tools.set(shortName, tool);
			group.tools.set(tool.name, tool);
		} else {
			directTools.set(tool.name, tool);
			bindings.push({
				name: tool.name,
				exposed: sanitizeJsIdentifier(tool.name),
				description: tool.description.trim(),
			});
		}
	}

	for (const [serverName, group] of mcpServers) {
		bindings.push({
			name: serverName,
			exposed: group.exposed,
			description: `MCP server ${serverName} (${new Set([...group.tools.values()].map((tool) => tool.name)).size} tools). Call () to list, ({ tool }) for schema, ({ tool, args }) to call.`,
		});
	}

	return { bindings, mcpServers, directTools };
}

export function buildCodexExecDescription(loadout: ToolLoadout, stateMode: VmStateMode = "scoped-repl"): string {
	const callable = loadout.callable.filter((t) => !CODEMODE_WRAPPER_TOOLS.has(t.name));
	const summary = formatCodexToolSummary(collectToolContracts(loadout, callable), (name) => loadout.getNamespace(name));
	return `${codexInstructions(stateMode)}\n\n${summary}`;
}

const MIN_ADAPTIVE_WAIT_MS = 5_000;
const MAX_ADAPTIVE_WAIT_MS = 1_800_000;

export function adaptiveWaitMs(requestedMs: number, previousIncompleteWaits: number): number {
	const multiplier = 2 ** previousIncompleteWaits;
	const grown = requestedMs * multiplier * 2;
	const adaptive = Math.min(MAX_ADAPTIVE_WAIT_MS, Math.max(MIN_ADAPTIVE_WAIT_MS * multiplier, grown));
	return Math.max(requestedMs, adaptive);
}

export function registerCodexVmDialect(
	pi: ExtensionAPI,
	engine: VmEngine,
	getStateMode: () => VmStateMode = () => "scoped-repl",
): void {
	const waitAttempts = new Map<string, number>();

	pi.registerTool({
		name: "exec",
		label: "exec",
		description: codexInstructions("scoped-repl"),
		promptSnippet: "Run JavaScript/TypeScript in the session VM; other tools are called from inside it",
		exposure: "model-only",
		defaultActive: false,
		executionMode: "sequential",
		reachesTools: () => [],
		parameters: Type.Object({
			code: Type.String({ description: "JavaScript or erasable TypeScript code to execute in the session VM." }),
			yield_time_ms: Type.Optional(
				Type.Number({ description: "Optional milliseconds to wait before yielding a running cell_id." }),
			),
			max_output_tokens: Type.Optional(
				Type.Number({ description: "Optional output budget in approximate tokens (4 chars/token)." }),
			),
		}),
		prepareLoadout(loadout) {
			const hiddenDeclarations = loadout.declared
				.map((t) => t.name)
				.filter((name) => name !== "exec" && name !== "wait");
			return {
				hiddenDeclarations,
				descriptions: {
					exec: buildCodexExecDescription(loadout, getStateMode()) + connecting(pi),
				},
			};
		},
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const pending = pendingServers(pi);
			const metadata = toolMetadata(pi);
			const { bindings, mcpServers, directTools } = buildCodexBindings(
				ctx.tools,
				(name) => metadata.get(name)?.namespace,
			);
			const servers = new Set([...mcpServers.keys(), ...pending.keys()]);
			for (const name of pending.keys()) {
				if (!mcpServers.has(name))
					bindings.push({
						name,
						exposed: sanitizeJsIdentifier(name),
						description: "MCP server connecting. Call () to list tools.",
					});
			}
			for (const binding of bindings)
				binding.guidelines = normalizeGuidelines(metadata.get(binding.name)?.promptGuidelines);
			const maxOutputChars =
				params.max_output_tokens !== undefined ? Math.max(1000, Math.floor(params.max_output_tokens * 4)) : 64_000;

			const outcome = await engine.run({
				code: params.code,
				stateMode: getStateMode(),
				stripTypes: true,
				allowTopLevelReturn: true,
				discardReturn: false,
				errorClass: "Error",
				timeoutMs: 120_000,
				yieldTimeMs: params.yield_time_ms,
				maxOutputChars,
				pauseTimersOnToolCalls: true,
				toolContext: ctx,
				tools: bindings,
				namespaceFor: (name) => (servers.has(name) ? name : undefined),
				waitForNamespace: namespaceResolver(pi, pending, (ns) => hasNamespaceTools(pi, ctx.tools, ns)),
				onWaiting: (names) => onUpdate?.({ content: [], details: { waitingNamespaces: names } }),
				signal,
				async callTool(name, args, callSignal, parent) {
					callSignal.throwIfAborted();
					if (!parent) throw new Error("No active exec or wait call");
					if (servers.has(name)) {
						// Discovery may have registered new tools while the script was waiting.
						const current = toolMetadata(pi);
						const mcpGroup = buildCodexBindings(parent.tools, (tool) => current.get(tool)?.namespace).mcpServers.get(
							name,
						);
						if (!mcpGroup) throw new Error(`No callable tools on MCP server "${name}"`);
						const req = (args && typeof args === "object" ? args : {}) as {
							tool?: unknown;
							args?: unknown;
						};
						if (typeof req.tool !== "string" || !req.tool.trim()) {
							const seen = new Set<string>();
							const list: Array<{ name: string; description: string }> = [];
							for (const t of mcpGroup.tools.values()) {
								if (seen.has(t.name)) continue;
								seen.add(t.name);
								const shortName = t.name.startsWith(`${mcpGroup.serverName}__`)
									? t.name.slice(mcpGroup.serverName.length + 2)
									: t.name;
								list.push({ name: shortName, description: t.description });
							}
							return { value: { server: mcpGroup.serverName, tools: list } };
						}
						const target = mcpGroup.tools.get(req.tool);
						if (!target) {
							throw new Error(`Unknown tool "${req.tool}" on MCP server "${mcpGroup.serverName}"`);
						}
						if (req.args === undefined) {
							return {
								value: {
									server: mcpGroup.serverName,
									tool: req.tool,
									description: target.description,
									parameters: target.parameters,
								},
							};
						}
						const res = await parent.executeTool(target.name, req.args, { signal: callSignal });
						const extracted = extractToolResult(res);
						if (!extracted.ok) throw new Error(extracted.error);
						return extracted.result;
					}

					if (!directTools.has(name)) throw new Error(`Unknown tool "${name}"`);
					const res = await parent.executeTool(name, args ?? {}, { signal: callSignal });
					const extracted = extractToolResult(res);
					if (!extracted.ok) throw new Error(extracted.error);
					return extracted.result;
				},
			});

			return formatOutcomeToAgentToolResult(outcome, { includeBindings: true });
		},
	});

	pi.registerTool({
		name: "wait",
		label: "wait",
		description: "Wait for a yielded `exec` cell_id to produce more output or complete, or terminate it.",
		exposure: "model-only",
		defaultActive: false,
		executionMode: "sequential",
		parameters: Type.Object({
			cell_id: Type.String({ description: "The cell_id returned by a yielded exec call." }),
			yield_time_ms: Type.Optional(
				Type.Number({ description: "Optional milliseconds to wait before yielding again." }),
			),
			terminate: Type.Optional(Type.Boolean({ description: "Set true to terminate the running cell." })),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (params.terminate) {
				waitAttempts.delete(params.cell_id);
				const outcome = await engine.wait(params.cell_id, {
					terminate: true,
					signal,
				});
				return formatOutcomeToAgentToolResult(outcome, { includeBindings: true });
			}

			const attempt = waitAttempts.get(params.cell_id) ?? 0;
			const yieldTimeMs =
				params.yield_time_ms !== undefined ? adaptiveWaitMs(Math.max(0, params.yield_time_ms), attempt) : undefined;
			try {
				const outcome = await engine.wait(params.cell_id, {
					yieldTimeMs,
					toolContext: ctx,
					onWaiting: (names) => onUpdate?.({ content: [], details: { waitingNamespaces: names } }),
					signal,
				});
				if (outcome.status === "yielded") {
					waitAttempts.set(params.cell_id, attempt + 1);
				} else {
					waitAttempts.delete(params.cell_id);
				}
				return formatOutcomeToAgentToolResult(outcome, { includeBindings: true });
			} catch (error) {
				waitAttempts.delete(params.cell_id);
				throw error;
			}
		},
	});
}
