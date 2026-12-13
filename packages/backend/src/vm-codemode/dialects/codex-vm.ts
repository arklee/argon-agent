import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ToolLoadout } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CODEMODE_WRAPPER_TOOLS } from "../../codemode-registry.ts";
import type { VmEngine } from "../engine.ts";
import {
	checkBudget,
	EXEC_GRAMMAR,
	MAX_EXEC_YIELD_MS,
	MAX_OUTPUT_TOKENS,
	MAX_WAIT_YIELD_MS,
	parseExecInput,
} from "../exec-input.ts";
import { connecting, hasNamespaceTools, namespaceResolver, pendingServers, toolMetadata } from "../pending.ts";
import {
	codexSignature,
	collectToolContracts,
	formatCodexToolSummary,
	mcpNamespace,
	normalizeGuidelines,
	sanitizeJsIdentifier,
} from "../sdk-declarations.ts";
import { extractToolResult, formatOutcomeToAgentToolResult } from "../tool-bridge.ts";
import type { VmStateMode, VmToolBinding } from "../types.ts";

const DEFAULT_YIELD_MS = 10_000;
const outputChars = (tokens = 10_000) => tokens * 4;
const processHint = "For an exec_command session_id, call tools.write_stdin({ session_id }) inside exec instead.";

const codexInstructions = (stateMode: VmStateMode) =>
	[
		stateMode === "scoped-repl"
			? "Execute JavaScript or erasable TypeScript in a persistent session-local VM (`scoped-repl`). Top-level `const`, `let`, `var`, `function`, and `class` bindings persist across `exec` calls and can be re-declared."
			: "Execute JavaScript or erasable TypeScript in a fresh session-local VM for each exec call. Variables, globals, and store/load state do not persist across exec calls. wait resumes the same running cell without resetting its state. Completed external tool effects remain.",
		"",
		'For raw input send JavaScript directly, optionally starting with // @exec: {"yield_time_ms":10000,"max_output_tokens":2000}. For JSON input use code and optional yield_time_ms, max_output_tokens fields.',
		"Globals:",
		"- `ALL_TOOLS` — array of { name, description, guidelines }; look up a full contract with `ALL_TOOLS.find(t => t.name === 'NAME')`.",
		"- `tools.<name>(args)` — call an available tool asynchronously.",
		"- `tools.mcp__<server>(req?)` — folded MCP server binding: call `()` to list tools, `({ tool })` for schema, `({ tool, args })` to invoke.",
		"- `text(value)` / `image(value)` / `content(blocks)` / `console.log(...)` — emit output.",
		"- `store(key, value)` / `load(key)` — store/load small JSON state in the current VM environment.",
		"- `exit()` — finish the cell early.",
		`Integer budgets (both default to 10000): yield_time_ms 0–${MAX_EXEC_YIELD_MS} (paused during tool calls), max_output_tokens 0–${MAX_OUTPUT_TOKENS} (~4 chars/token). Resume a yielded JS cell_id with wait; new tool calls queue until then.`,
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

// Check pi's current registration, not just the name: inline extensions are replaceable.
// pi's wrappers retain the original schema reference. Fail closed for a stale binding.
function verifiedPatch(tools: readonly AgentTool[], metadata?: ReturnType<typeof toolMetadata>) {
	const info = metadata?.get("apply_patch");
	if (info?.sourceInfo?.source !== "builtin" || info.sourceInfo.path !== "builtin:apply-patch") return;
	return tools.find((tool) => tool.name === info.name && tool.parameters === info.parameters);
}

export function buildCodexExecDescription(
	loadout: ToolLoadout,
	stateMode: VmStateMode = "scoped-repl",
	metadata?: ReturnType<typeof toolMetadata>,
): string {
	const callable = loadout.callable.filter((t) => !CODEMODE_WRAPPER_TOOLS.has(t.name));
	const { directTools } = buildCodexBindings(callable, (name) => loadout.getNamespace(name));
	const patch = verifiedPatch([...directTools.values()], metadata);
	const summary = formatCodexToolSummary(
		collectToolContracts(loadout, callable),
		(name) => loadout.getNamespace(name),
		patch,
	);
	const examples: string[] = [];
	if (directTools.has("exec_command"))
		examples.push(
			processHint,
			'text(await Promise.all(["pwd", "git status --short"].map(cmd => tools.exec_command({ cmd }))));',
		);
	else if (directTools.has("bash")) examples.push('text(await tools.bash({ command: "pwd" }));');
	else if (directTools.has("read")) examples.push('text(await tools.read({ path: "README.md" }));');
	if (patch) examples.push("text(await tools.apply_patch(patch)); // patch is a multiline string");
	if (directTools.has("view_image")) examples.push('image(await tools.view_image({ path: "screenshot.png" }));');
	return [codexInstructions(stateMode), ...examples, "", summary].join("\n");
}

const MIN_ADAPTIVE_WAIT_MS = 5_000;
const budget = (maximum: number, description: string) =>
	Type.Optional(Type.Integer({ minimum: 0, maximum, description }));

export function adaptiveWaitMs(requestedMs: number, previousIncompleteWaits: number): number {
	const initial = Math.max(MIN_ADAPTIVE_WAIT_MS, requestedMs * 2);
	return Math.min(MAX_WAIT_YIELD_MS, initial * 2 ** previousIncompleteWaits);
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
		constrainedSampling: { type: "grammar", variants: { openai_lark: EXEC_GRAMMAR } },
		parameters: Type.Object({
			code: Type.String({ description: "JavaScript or erasable TypeScript code to execute in the session VM." }),
			yield_time_ms: budget(MAX_EXEC_YIELD_MS, "Milliseconds before yielding a running cell_id (default 10000)."),
			max_output_tokens: budget(MAX_OUTPUT_TOKENS, "Output budget (default 10000 tokens, ~4 chars/token)."),
		}),
		prepareLoadout(loadout) {
			const hiddenDeclarations = loadout.declared
				.map((t) => t.name)
				.filter((name) => name !== "exec" && name !== "wait");
			return {
				hiddenDeclarations,
				descriptions: {
					exec: buildCodexExecDescription(loadout, getStateMode(), toolMetadata(pi)) + connecting(pi),
				},
			};
		},
		async execute(_toolCallId, input, signal, onUpdate, ctx) {
			const params = parseExecInput(input);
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
			const patch = verifiedPatch(ctx.tools, metadata);
			for (const binding of bindings) {
				binding.guidelines = normalizeGuidelines(metadata.get(binding.name)?.promptGuidelines);
				const tool = directTools.get(binding.name);
				if (tool) binding.description = `${binding.description}\n${codexSignature(tool, tool === patch)}`;
			}
			const maxOutputChars = outputChars(params.max_output_tokens);

			const outcome = await engine.run({
				code: params.code,
				stateMode: getStateMode(),
				stripTypes: true,
				allowTopLevelReturn: true,
				discardReturn: false,
				errorClass: "Error",
				timeoutMs: 120_000,
				yieldTimeMs: params.yield_time_ms ?? DEFAULT_YIELD_MS,
				maxOutputChars,
				pendingOutputChars: Math.max(maxOutputChars, 64_000),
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
					if (name === "apply_patch" && typeof args === "string" && patch) {
						const current = verifiedPatch(parent.tools, toolMetadata(pi));
						if (current?.parameters !== patch.parameters)
							throw new Error("Built-in apply_patch is no longer available");
						args = { input: args };
					}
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
		description: `Resume a yielded exec cell_id for new output only, or terminate it. Integer budgets (both default to 10000): yield_time_ms 0–${MAX_WAIT_YIELD_MS} (explicit waits back off up to ${MAX_WAIT_YIELD_MS} ms), max_tokens 0–${MAX_OUTPUT_TOKENS}.`,
		exposure: "model-only",
		defaultActive: false,
		executionMode: "sequential",
		parameters: Type.Object({
			cell_id: Type.String({ description: "The JS cell_id returned by exec, not a process ID." }),
			yield_time_ms: budget(MAX_WAIT_YIELD_MS, "Defaults to 10000 ms. Explicit waits adaptively increase on retries."),
			max_tokens: budget(MAX_OUTPUT_TOKENS, "New output budget (default 10000 tokens, ~4 chars/token)."),
			terminate: Type.Optional(Type.Boolean({ description: "Set true to terminate the running cell." })),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (/^\d+$/.test(params.cell_id)) {
				const hint = !ctx?.tools || ctx.tools.some((tool) => tool.name === "write_stdin") ? ` ${processHint}` : "";
				throw new Error(`wait requires an exec cell_id.${hint}`);
			}

			if (params.yield_time_ms !== undefined)
				checkBudget("wait: yield_time_ms", params.yield_time_ms, MAX_WAIT_YIELD_MS);
			if (params.max_tokens !== undefined) checkBudget("wait: max_tokens", params.max_tokens, MAX_OUTPUT_TOKENS);

			const attempt = waitAttempts.get(params.cell_id) ?? 0;
			const yieldTimeMs =
				params.yield_time_ms !== undefined ? adaptiveWaitMs(params.yield_time_ms, attempt) : DEFAULT_YIELD_MS;
			try {
				const outcome = await engine.wait(params.cell_id, {
					yieldTimeMs,
					maxOutputChars: outputChars(params.max_tokens),
					terminate: params.terminate,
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
