import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolLoadout } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { buildCodexBindings, buildCodexExecDescription } from "./dialects/codex-vm.ts";
import { buildPtcDescription } from "./dialects/ptc.ts";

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
