import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ToolLoadout, ToolNamespace } from "@earendil-works/pi-coding-agent";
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
import { hasNamespaceTools, namespaceResolver, pendingServers, toolMetadata } from "../pending.ts";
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

import { searchTools } from "./tool-search.ts";

const DEFAULT_YIELD_MS = 10_000;
const outputChars = (tokens = 10_000) => tokens * 4;
const processHint =
	"A process session_id is not a wait cell_id. Use tools.write_stdin inside exec only to inspect output or stop a process.";

const codexInstructions = (stateMode: VmStateMode) =>
	[
		stateMode === "scoped-repl"
			? "Execute JavaScript or erasable TypeScript in a persistent session-local VM (`scoped-repl`). Top-level `const`, `let`, `var`, `function`, and `class` bindings persist across `exec` calls and can be re-declared."
			: "Execute JavaScript or erasable TypeScript in a fresh session-local VM for each exec call. Variables and globals do not persist across exec calls. Use store/load to keep JSON data across calls. wait resumes the same running cell without resetting its state. Completed external tool effects remain.",
		"",
		'For raw input send JavaScript directly, optionally starting with // @exec: {"yield_time_ms":10000,"max_output_tokens":2000}. For JSON input use code and optional yield_time_ms, max_output_tokens fields.',
		"Globals:",
		"- `ALL_TOOLS` lists { name, description, signature, guidelines }, including deferred tools omitted here. Availability can change between cells.",
		"- Call `await tools.<name>(args)` or `await tools.mcp__<server>__<tool>(args)` using normalized JavaScript identifiers.",
		"- Batch independent searches and reads with Promise.allSettled and inspect each result. Run dependent operations in order.",
		'- Use `await tools.tool_search({query: "...", limit: 8})` for BM25-ranked discovery (default 8). It returns `{tools: [{name, description, signature}]}` with full TypeScript declarations. Print results with `text()` and inspect unfamiliar declarations before calling `tools[result.name](args)` in a later cell.',
		"- `tools.mcp__<server>(req?)` waits for connection. Use `()` to list, `({ tool })` for schema, `({ tool, args })` to invoke.",
		"- `text(value)` / `image(value)` / `content(blocks)` / `console.log(...)` — emit output.",
		"- `store(key, value)` / `load(key)` — keep small JSON values in memory for this session.",
		"- `notify(value)` — show a live update and include it in the next exec or wait response.",
		"- `exit()` — finish the cell early.",
		`Integer budgets (both default to 10000): yield_time_ms 0–${MAX_EXEC_YIELD_MS} (paused during tool calls), max_output_tokens 0–${MAX_OUTPUT_TOKENS} (~4 chars/token). Resume a yielded JS cell_id with wait; new tool calls queue until then.`,
	].join("\n");

interface McpServerGroup {
	serverName: string;

	tools: Map<string, AgentTool>;
}

function groupTools(callableTools: readonly AgentTool[], getNamespace: ToolLoadout["getNamespace"]) {
	const mcpServers = new Map<string, McpServerGroup>();
	const directTools = new Map<string, AgentTool>();

	for (const tool of callableTools) {
		if (CODEMODE_WRAPPER_TOOLS.has(tool.name)) continue;
		const serverName = mcpNamespace(tool.name, getNamespace(tool.name));

		if (serverName) {
			let group = mcpServers.get(serverName);
			if (!group) {
				group = {
					serverName,
					tools: new Map(),
				};
				mcpServers.set(serverName, group);
			}
			group.tools.set(tool.name, tool);
		} else {
			directTools.set(tool.name, tool);
		}
	}
	return { mcpServers, directTools };
}

export function buildCodexBindings(
	callableTools: readonly AgentTool[],
	getNamespace: ToolLoadout["getNamespace"],
	pending: Iterable<string> = [],
	metadata?: ReturnType<typeof toolMetadata>,
) {
	const { mcpServers, directTools } = groupTools(callableTools, getNamespace);
	const bindings: VmToolBinding[] = [];
	const aliases = new Map<string, { server: string; target: string }>();
	const patch = verifiedPatch(callableTools, metadata);
	const used = new Set(["tool_search"]);
	function allocate(base: string) {
		let exposed = base;
		for (let i = 2; used.has(exposed); i++) exposed = `${base}_${i}`;
		used.add(exposed);
		return exposed;
	}
	function addTool(tool: AgentTool, name: string, base: string) {
		const exposed = allocate(base);
		const signature = codexSignature(tool, tool === patch, exposed);
		bindings.push({
			name,
			exposed,
			signature,
			description: tool.description.trim(),
			guidelines: normalizeGuidelines(metadata?.get(tool.name)?.promptGuidelines),
		});
	}
	for (const tool of directTools.values()) addTool(tool, tool.name, sanitizeJsIdentifier(tool.name));
	const servers = new Set([...mcpServers.keys(), ...pending]);
	// Reserve folded names (including connecting servers) before allocating aliases.
	for (const name of [...servers].sort()) {
		const group = mcpServers.get(name);
		const exposed = allocate(sanitizeJsIdentifier(name));
		bindings.push({
			name,
			exposed,
			signature: `${exposed}(req?: { tool?: string; args?: Record<string, unknown> }): Promise<unknown>;`,
			description: group
				? `MCP server ${name} (${group.tools.size} tools). Call () to list, ({ tool }) for schema, ({ tool, args }) to call.`
				: "MCP server connecting. Call () to list tools.",
		});
	}
	for (const server of [...mcpServers.keys()].sort()) {
		const group = mcpServers.get(server);
		if (!group) continue;
		for (const tool of [...group.tools.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
			const full = tool.name.startsWith(`${server}__`) ? tool.name : `${server}__${tool.name}`;
			// Dispatch keys are private, separate from both JS names and pi tool names.
			const key = `\0mcp:${tool.name}`;
			aliases.set(key, { server, target: tool.name });
			addTool(tool, key, full.replace(/[^A-Za-z0-9_$]/gu, "_"));
		}
	}
	bindings.push({
		name: "tool_search",
		exposed: "tool_search",
		description: "Search available tools by name and description.",
		signature:
			"tool_search(args: { query: string; limit?: number }): Promise<{ tools: { name: string; description: string; signature: string }[] }>;",
	});
	return { bindings, mcpServers, directTools, aliases, servers, patch };
}

// Check pi's current registration, not just the name: inline extensions are replaceable.
// pi's wrappers retain the original schema reference. Fail closed for a stale binding.
function verifiedPatch(tools: readonly AgentTool[], metadata?: ReturnType<typeof toolMetadata>) {
	const info = metadata?.get("apply_patch");
	if (info?.sourceInfo?.source !== "builtin" || info.sourceInfo.path !== "builtin:apply-patch") return;
	return tools.find((tool) => tool.name === info.name && tool.parameters === info.parameters);
}

/**
 * Configured MCP servers by name and summary only. Connected and still-connecting servers read the same,
 * so a connection finishing mid-session does not change the prompt; their tools stay in ALL_TOOLS.
 */
function mcpServerList(loadout: ToolLoadout, callable: readonly AgentTool[], pending: readonly ToolNamespace[]) {
	const servers = new Map<string, string | undefined>();
	for (const tool of callable) {
		const ns = loadout.getNamespace(tool.name);
		const name = mcpNamespace(tool.name, ns);
		if (name && !servers.has(name)) servers.set(name, ns?.description);
	}
	for (const ns of pending) if (!servers.has(ns.name)) servers.set(ns.name, ns.description);
	if (!servers.size) return [];
	const lines = [...servers]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([name, description]) => {
			const summary = description?.replace(/\s+/g, " ").trim();
			const capped = summary && summary.length > 120 ? `${summary.slice(0, 119)}…` : summary;
			return `- ${sanitizeJsIdentifier(name)}${capped ? `: ${capped}` : ""}`;
		});
	return ["", "MCP servers (find their tools with tools.tool_search or ALL_TOOLS):", ...lines];
}

export function buildCodexExecDescription(
	loadout: ToolLoadout,
	stateMode: VmStateMode = "scoped-repl",
	metadata?: ReturnType<typeof toolMetadata>,
	pendingNamespaces: readonly ToolNamespace[] = [],
): string {
	const callable = loadout.callable.filter((t) => !CODEMODE_WRAPPER_TOOLS.has(t.name));
	const { directTools } = groupTools(callable, (name) => loadout.getNamespace(name));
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
	else if (directTools.has("powershell")) examples.push('text(await tools.powershell({ command: "Get-Location" }));');
	else if (directTools.has("bash")) examples.push('text(await tools.bash({ command: "pwd" }));');
	else if (directTools.has("read")) examples.push('text(await tools.read({ path: "README.md" }));');
	if (patch) examples.push("text(await tools.apply_patch(patch)); // patch is a multiline string");
	if (directTools.has("view_image")) examples.push('image(await tools.view_image({ path: "screenshot.png" }));');
	return [
		codexInstructions(stateMode),
		...examples,
		"",
		summary,
		...mcpServerList(loadout, callable, pendingNamespaces),
	].join("\n");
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
					exec: buildCodexExecDescription(
						loadout,
						getStateMode(),
						toolMetadata(pi),
						pi
							.getPendingNamespaces()
							.map(({ namespace }) => namespace)
							.filter((ns) => ns.name.startsWith("mcp__")),
					),
				},
			};
		},
		async execute(_toolCallId, input, signal, onUpdate, ctx) {
			const params = parseExecInput(input);
			const pending = pendingServers(pi);
			const metadata = toolMetadata(pi);
			const { bindings, servers, directTools, aliases, patch } = buildCodexBindings(
				ctx.tools,
				(name) => metadata.get(name)?.namespace,
				pending.keys(),
				metadata,
			);
			const maxOutputChars = outputChars(params.max_output_tokens);
			// A guessed `mcp__<server>__<tool>` that has no alias still reaches the host, so a tool that appeared
			// after the cell started is routed to its server and a wrong name gets a pointer instead of "not a function".
			const serverOf = (name: string) => {
				if (servers.has(name)) return name;
				let best: string | undefined;
				for (const server of servers) {
					const prefix = `${sanitizeJsIdentifier(server)}__`;
					if (name.startsWith(prefix) && name.length > prefix.length && (!best || server.length > best.length))
						best = server;
				}
				return best;
			};

			const outcome = await engine.run({
				code: params.code,
				enableNotify: true,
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
				dynamicPrefixes: ["mcp__"],
				namespaceFor: (name) => aliases.get(name)?.server ?? serverOf(name),
				waitForNamespace: namespaceResolver(pi, pending, (ns) => hasNamespaceTools(pi, ctx.tools, ns)),
				onNotify: (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} }),
				onWaiting: (names) => onUpdate?.({ content: [], details: { waitingNamespaces: names } }),
				signal,
				async callTool(name, args, callSignal, parent) {
					callSignal.throwIfAborted();
					if (name === "tool_search") return { value: searchTools(bindings, args) };
					const alias = aliases.get(name);
					if (alias) {
						name = alias.server;
						args = { tool: alias.target, args: args ?? {} };
					} else if (name.startsWith("mcp__") && !servers.has(name)) {
						const server = serverOf(name);
						if (!server) {
							const known = [...servers].map(sanitizeJsIdentifier).sort();
							throw new Error(
								`No MCP server matches tools.${name}. ${known.length ? `Connected servers: ${known.join(", ")}.` : "No MCP servers are connected."} Find tools with tools.tool_search({ query }) or ALL_TOOLS.`,
							);
						}
						args = { tool: name.slice(sanitizeJsIdentifier(server).length + 2), args: args ?? {} };
						name = server;
					}
					if (!parent) throw new Error("No active exec or wait call");
					if (servers.has(name)) {
						// Discovery may have registered new tools while the script was waiting.
						const current = toolMetadata(pi);
						const mcpGroup = groupTools(parent.tools, (tool) => current.get(tool)?.namespace).mcpServers.get(name);
						if (!mcpGroup) throw new Error(`No callable tools on MCP server "${name}"`);
						const req = (args && typeof args === "object" ? args : {}) as {
							tool?: unknown;
							args?: unknown;
						};
						if (typeof req.tool !== "string" || !req.tool.trim()) {
							const list: Array<{ name: string; description: string }> = [];
							for (const t of mcpGroup.tools.values()) {
								const shortName = t.name.startsWith(`${mcpGroup.serverName}__`)
									? t.name.slice(mcpGroup.serverName.length + 2)
									: t.name;
								list.push({ name: shortName, description: t.description });
							}
							return { value: { server: mcpGroup.serverName, tools: list } };
						}
						// A flat alias pins the exact canonical name captured at cell start.
						const target = alias
							? mcpGroup.tools.get(alias.target)
							: (mcpGroup.tools.get(`${name}__${req.tool}`) ?? mcpGroup.tools.get(req.tool));
						if (!target) {
							throw new Error(
								`Unknown tool "${req.tool}" on MCP server "${mcpGroup.serverName}". Call tools.${sanitizeJsIdentifier(mcpGroup.serverName)}() to list its tools.`,
							);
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
					onNotify: (text) => onUpdate?.({ content: [{ type: "text", text }], details: {} }),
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
