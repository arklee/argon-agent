import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ToolLoadout } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { buildCodexBindings, buildCodexExecDescription, registerCodexVmDialect } from "./dialects/codex-vm.ts";
import { buildPtcDescription, registerPtcDialect } from "./dialects/ptc.ts";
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

	it("codex_vm folds MCP server tools into a single binding", () => {
		const desc = buildCodexExecDescription(loadout);
		expect(desc).toContain("read(args:");
		expect(desc).toContain("mcp__github(req?:");
		expect(desc).not.toContain("mcp__github__list_issues(");
	});

	it.each([buildCodexExecDescription, buildPtcDescription])(
		"describes per-call state without persistent claims",
		(describe) => {
			const description = describe(loadout, "stateless");
			expect(description).toContain("fresh session-local");
			expect(description).toContain("do not persist across");
			expect(description).toContain("Completed external tool effects remain");
			expect(description).not.toContain("persistent `scoped-repl`");
		},
	);

	it.each([registerCodexVmDialect, registerPtcDialect])(
		"reads state configuration lazily for loadout and execution",
		async (register) => {
			const registerTool = vi.fn();
			const pi = { registerTool, getAllTools: () => [] } as unknown as ExtensionAPI;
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
		const namespace = { name: "mcp__github" };
		const grouped = [{ ...fakeTool("search", "Search"), namespace }, tools[1]!];
		const { bindings } = buildCodexBindings(grouped);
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
		expect(codex).toContain("mcp__github(req?:");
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
});
