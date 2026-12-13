import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ToolLoadout } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import {
	adaptiveWaitMs,
	buildCodexBindings,
	buildCodexExecDescription,
	registerCodexVmDialect,
} from "./dialects/codex-vm.ts";
import { buildPtcDescription, registerPtcDialect } from "./dialects/ptc.ts";
import { searchTools } from "./dialects/tool-search.ts";
import { VmEngine } from "./engine.ts";
import type { VmStateMode } from "./types.ts";

function fakeTool(name: string, description: string): AgentTool {
	return {
		name,
		label: name,
		description,
		parameters: Type.Object({ query: Type.String({ description: "Search query" }) }),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	};
}

it("lists large non-Codex tools by name and keeps their full signature in ALL_TOOLS", () => {
	const big = (name: string): AgentTool => ({
		...fakeTool(name, `${name} does many things`),
		parameters: Type.Object({
			action: Type.Union(Array.from({ length: 40 }, (_, i) => Type.Literal(`action_number_${i}`))),
		}),
	});
	const tools = [fakeTool("read", "Read a file"), big("browser"), big("exec_command")];
	const loadout: ToolLoadout = {
		declared: tools,
		callable: tools,
		registered: tools,
		getExposure: () => "direct",
		getNamespace: () => undefined,
		getPromptGuidelines: () => [],
	};
	const desc = buildCodexExecDescription(loadout);
	expect(desc).not.toContain("browser(args:");
	expect(desc).toContain("Deferred tools, called as tools.NAME(args)");
	// Listed by the exact ALL_TOOLS name, so ALL_TOOLS.find(t => t.name === "browser") works.
	expect(desc).toContain("\n- browser: browser does many things");
	expect(desc).toContain("exec_command(args:");
	expect(desc).toContain("read(args:");
	const { bindings } = buildCodexBindings(tools, () => undefined);
	expect(bindings.find((b) => b.name === "browser")?.signature).toContain("action_number_39");
});

describe("dialects SDK & loadout descriptions", () => {
	const tools = [
		fakeTool("read", "Read a file"),
		fakeTool("mcp__github__list_issues", "List GitHub issues"),
		fakeTool("mcp__github__get_issue", "Get GitHub issue"),
	];

	const loadout: ToolLoadout = {
		declared: tools,
		callable: tools,
		registered: tools,
		getExposure: () => "direct",
		getNamespace: (name) =>
			name.startsWith("mcp__github__") ? { name: "mcp__github", description: "GitHub MCP server" } : undefined,
		getPromptGuidelines: () => [],
	};

	it("codex_vm keeps the description stable when MCP tools arrive", () => {
		const desc = buildCodexExecDescription(loadout);
		expect(desc).toContain("declare function notify(value: string | number | boolean | undefined | null): void");
		expect(buildPtcDescription(loadout)).not.toContain("notify(");
		expect(desc).toContain("read(args:");
		expect(desc).toContain("tools.mcp__<server>(req?)");
		expect(desc).toContain("tools.tool_search");
		// The same server while still connecting: listed identically, without its tools.
		const github = { name: "mcp__github", description: "GitHub MCP server" };
		expect(desc).toBe(
			buildCodexExecDescription({ ...loadout, callable: tools.slice(0, 1) }, undefined, undefined, [github]),
		);
		expect(desc).toContain("- mcp__github: GitHub MCP server");
		expect(desc).not.toContain("mcp__github__list_issues(");
		expect(buildCodexExecDescription({ ...loadout, callable: tools.slice(0, 1) })).not.toContain("MCP servers");
	});

	it.each([buildCodexExecDescription, buildPtcDescription])(
		"describes per-call environments with session storage",
		(describe) => {
			const description = describe(loadout, "stateless");
			expect(description).toContain("fresh session-local");
			expect(description).toContain("store/load");
			expect(description).toContain("do not persist across");
			expect(description).toContain("Completed external tool effects remain");
			expect(description).not.toContain("persistent `scoped-repl`");
		},
	);

	it.each([registerCodexVmDialect, registerPtcDialect])(
		"reads state configuration lazily for loadout and execution",
		async (register) => {
			const registerTool = vi.fn();
			const pi = { registerTool, getPendingNamespaces: () => [], getAllTools: () => [] } as unknown as ExtensionAPI;
			const engine = new VmEngine();
			const run = vi.spyOn(engine, "run").mockResolvedValue({
				status: "completed",
				output: [],
				outputTruncated: false,
				bindings: [],
				durationMs: 0,
			});
			let mode: VmStateMode = "scoped-repl";
			const getter = vi.fn(() => mode);
			register(pi, engine, getter);
			expect(getter).not.toHaveBeenCalled();
			const tool = registerTool.mock.calls[0]![0];
			for (const stateMode of ["stateless", "scoped-repl"] as const) {
				mode = stateMode;
				const prepared = tool.prepareLoadout(loadout);
				expect(prepared.descriptions[tool.name]).toContain(mode === "stateless" ? "fresh session-local" : "persistent");
				await tool.execute("call", { code: "", description: "test" }, undefined, undefined, { tools: [] });
				expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ stateMode }));
			}
			await engine.dispose();
		},
	);

	it("counts distinct MCP tools including namespace-only names", () => {
		const grouped = [fakeTool("search", "Search"), tools[1]!];
		const { bindings } = buildCodexBindings(grouped, (name) =>
			name === "search" ? { name: "mcp__github" } : undefined,
		);
		expect(bindings[0]?.description).toContain("(2 tools)");
	});

	it("ptc generates full deterministic TypeScript SDK declarations", () => {
		const desc = buildPtcDescription(loadout);
		expect(desc).toContain("declare const tools:");
		expect(desc).toContain("mcp__github__list_issues(");
		expect(desc).toContain("mcp__github__get_issue(");
		expect(desc).toContain("read(");
	});
	it("preserves full descriptions and normalized guidelines for folded tools", () => {
		const longDescription = `First line ${"detail ".repeat(35)}\nSecond line remains intact.`;
		const detailed = fakeTool("long-tool", `  ${longDescription}  `);
		const plain = fakeTool("plain", "No rules");
		const withRules: ToolLoadout = {
			...loadout,
			callable: [detailed, plain, ...tools.slice(1)],
			getPromptGuidelines: (name) =>
				name === "long-tool"
					? [" First rule ", "Second rule", "", "First rule"]
					: name.startsWith("mcp__")
						? ["MCP rule"]
						: [],
		};
		const codex = buildCodexExecDescription(withRules);
		expect(codex).toContain("- tools.long_tool: First rule\n- tools.long_tool: Second rule");
		expect(codex).not.toContain("- tools.plain:");
		expect(codex).not.toContain("MCP rule");
		expect(codex).toContain("tools.mcp__<server>(req?)");
		expect(codex).not.toContain("mcp__github__list_issues(");
		const ptc = buildPtcDescription(withRules);
		expect(ptc).toContain(longDescription.replace("\n", "\n   * "));
		expect(ptc).toContain("   * - First rule\n   * - Second rule");
		expect(ptc).toContain("   * No rules\n   */");
		expect(ptc).not.toContain("   * - \n");
	});

	it("omits the Codex guidelines section when no tools have guidelines", () => {
		expect(buildCodexExecDescription(loadout)).not.toContain("Tool guidelines:");
	});

	it("computes adaptiveWaitMs with exponential backoff and cap", () => {
		expect(adaptiveWaitMs(100, 0)).toBe(5_000);
		expect(adaptiveWaitMs(100, 1)).toBe(10_000);
		expect(adaptiveWaitMs(10_000, 0)).toBe(20_000);
		expect(adaptiveWaitMs(10_000, 1)).toBe(40_000);
		expect(adaptiveWaitMs(1_000_000, 3)).toBe(1_800_000);
		expect(adaptiveWaitMs(2_000_000, 0)).toBe(1_800_000);
		expect(adaptiveWaitMs(0, 1024)).toBe(1_800_000);
	});

	it("declares sequential executionMode on exec, wait, and run_code, and pauses timers for codex_vm exec", async () => {
		const registerTool = vi.fn();
		const pi = { registerTool, getPendingNamespaces: () => [], getAllTools: () => [] } as unknown as ExtensionAPI;
		const engine = new VmEngine();
		const run = vi.spyOn(engine, "run").mockResolvedValue({
			status: "completed",
			output: [],
			outputTruncated: false,
			bindings: [],
			durationMs: 0,
		});
		registerCodexVmDialect(pi, engine);
		registerPtcDialect(pi, engine);

		const registered = registerTool.mock.calls.map((c) => c[0]);
		const execTool = registered.find((t) => t.name === "exec");
		const waitTool = registered.find((t) => t.name === "wait");
		const runCodeTool = registered.find((t) => t.name === "run_code");
		expect(execTool?.executionMode).toBe("sequential");
		expect(waitTool?.executionMode).toBe("sequential");
		expect(runCodeTool?.executionMode).toBe("sequential");

		await execTool.execute("c1", { code: "return 1;" }, undefined, undefined, { tools: [] });
		expect(run).toHaveBeenCalledWith(
			expect.objectContaining({ pauseTimersOnToolCalls: true, yieldTimeMs: 10_000, maxOutputChars: 40_000 }),
		);
		await expect(waitTool.execute("w", { cell_id: "42137" })).rejects.toThrow("tools.write_stdin");
		await expect(
			waitTool.execute("w", { cell_id: "42137" }, undefined, undefined, { tools: [{ name: "write_stdin" }] }),
		).rejects.toThrow("tools.write_stdin");
		await expect(
			waitTool.execute("w", { cell_id: "42137" }, undefined, undefined, { tools: [{ name: "bash" }] }),
		).rejects.toThrow(/^wait requires an exec cell_id\.$/);
		await engine.dispose();
	});

	it("streams notify via Codex updates and leaves it undefined in PTC", async () => {
		const registerTool = vi.fn();
		const pi = { registerTool, getPendingNamespaces: () => [], getAllTools: () => [] } as unknown as ExtensionAPI;
		const engine = new VmEngine();
		try {
			registerCodexVmDialect(pi, engine);
			registerPtcDialect(pi, engine);
			const [exec, , runCode] = registerTool.mock.calls.map(([tool]) => tool);
			const update = vi.fn();
			const result = await exec.execute("call", { code: 'text("out"); notify(true)' }, undefined, update, {
				tools: [],
			});
			expect(update).toHaveBeenCalledWith({ content: [{ type: "text", text: "true" }], details: {} });
			expect(result.content[0].text).toContain("Notifications:\n- true\nout");
			const ptc = await runCode.execute("call", { code: "notify(true)" }, undefined, update, { tools: [] });
			expect(ptc.content[0].text).toContain("ReferenceError");
		} finally {
			await engine.dispose();
		}
	});

	it("budgets Codex returns and keeps PTC returns discarded", async () => {
		const registerTool = vi.fn();
		const pi = { registerTool, getPendingNamespaces: () => [], getAllTools: () => [] } as unknown as ExtensionAPI;
		const engine = new VmEngine();
		try {
			registerCodexVmDialect(pi, engine);
			registerPtcDialect(pi, engine);
			const [exec, , runCode] = registerTool.mock.calls.map(([tool]) => tool);
			const execute = (tool: typeof exec, code: string, args = {}) =>
				tool.execute("call", { code, ...args }, undefined, undefined, { tools: [] });
			const exact = await execute(exec, 'text("A"); return { answer: 42 };');
			expect(exact.content).toEqual([
				{ type: "text", text: expect.stringMatching(/^Script completed \(\d+ms\)\nA\n\{\n {2}"answer": 42\n\}$/) },
			]);
			const capped = await execute(exec, 'text("A"); return "x".repeat(2000);', { max_output_tokens: 300 });
			expect(capped.content[0].text.split("\n").slice(1, 3)).toEqual(["A", "x".repeat(1199)]);
			expect(capped.details.outputTruncated).toBe(true);
			const run = vi.spyOn(engine, "run");
			const discarded = await execute(runCode, 'text("A"); "x".repeat(100_000);');
			expect(run).toHaveBeenCalledWith(expect.objectContaining({ discardReturn: true, maxOutputChars: 64_000 }));
			expect(discarded.content).toEqual([
				{ type: "text", text: expect.stringMatching(/^Script completed \(\d+ms\)\nA$/) },
			]);
			expect(discarded.details.outputTruncated).toBe(false);
		} finally {
			await engine.dispose();
		}
	});

	it("applies exponential backoff on repeated yielded wait calls and resets on completion/terminate", async () => {
		const registerTool = vi.fn();
		const pi = { registerTool, getPendingNamespaces: () => [], getAllTools: () => [] } as unknown as ExtensionAPI;
		const engine = new VmEngine();
		const waitSpy = vi.spyOn(engine, "wait");
		registerCodexVmDialect(pi, engine);

		const waitTool = registerTool.mock.calls.map((c) => c[0]).find((t) => t.name === "wait");
		waitSpy
			.mockResolvedValueOnce({ status: "yielded", cellId: "cell_1", output: [], outputTruncated: false, durationMs: 1 })
			.mockResolvedValueOnce({ status: "yielded", cellId: "cell_1", output: [], outputTruncated: false, durationMs: 2 })
			.mockResolvedValueOnce({
				status: "completed",
				output: [],
				outputTruncated: false,
				bindings: [],
				durationMs: 3,
			})
			.mockResolvedValueOnce({ status: "yielded", cellId: "cell_1", output: [], outputTruncated: false, durationMs: 1 })
			.mockResolvedValueOnce({
				status: "failed",
				kind: "abort",
				error: "terminated",
				output: [],
				outputTruncated: false,
				bindings: [],
				stateReset: true,
				durationMs: 1,
			});

		await waitTool.execute("w1", { cell_id: "cell_1", yield_time_ms: 100, max_tokens: 3 });
		await waitTool.execute("w2", { cell_id: "cell_1", yield_time_ms: 100 });
		await waitTool.execute("w3", { cell_id: "cell_1", yield_time_ms: 100 });
		// After completion, attempt counter resets back to 0
		await waitTool.execute("w4", { cell_id: "cell_1" });
		await waitTool.execute("w5", { cell_id: "cell_1", terminate: true });

		expect(waitSpy.mock.calls[0]?.[1]?.yieldTimeMs).toBe(5_000);
		expect(waitSpy.mock.calls[1]?.[1]?.yieldTimeMs).toBe(10_000);
		expect(waitSpy.mock.calls[2]?.[1]?.yieldTimeMs).toBe(20_000);
		expect(waitSpy.mock.calls[0]?.[1]?.maxOutputChars).toBe(12);
		expect(waitSpy.mock.calls[3]?.[1]).toMatchObject({ yieldTimeMs: 10_000, maxOutputChars: 40_000 });
		expect(waitSpy.mock.calls[4]?.[1]?.terminate).toBe(true);
		await engine.dispose();
	});
});

it("ranks server and description terms with BM25 and limits search results", () => {
	const tools = Array.from({ length: 10 }, (_, i) =>
		fakeTool(`mcp__docs__lookup_${i}`, i === 9 ? "Find invoices" : "Find records"),
	);
	const { bindings } = buildCodexBindings(tools, () => undefined);
	expect(searchTools(bindings, { query: "lookup" }).tools).toHaveLength(8);
	expect(searchTools(bindings, { query: "docs invoices", limit: 1 }).tools).toEqual([
		{
			name: "mcp__docs__lookup_9",
			description: "Find invoices",
			signature: expect.stringContaining("mcp__docs__lookup_9(args:"),
		},
	]);
	expect(searchTools(bindings, { query: "unrelated" }).tools).toEqual([]);
});
