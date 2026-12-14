import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ToolLoadout, ToolNamespace } from "@earendil-works/pi-coding-agent";

const NON_IDENT = /[^A-Za-z0-9_$]/g;

/** Server and tool names can both contain "__". Split only for legacy tools without a declaration. */
export function mcpNamespace(name: string, declared?: ToolNamespace): string | undefined {
	if (declared) return declared.name.startsWith("mcp__") ? declared.name : undefined;
	return name.startsWith("mcp__") ? name.split("__", 2).join("__") : undefined;
}

/** Convert any tool or namespace name into a valid JavaScript identifier. */
export function sanitizeJsIdentifier(name: string): string {
	const cleaned = name.replace(NON_IDENT, "_");
	return /^[A-Za-z_$]/.test(cleaned) ? cleaned : `_${cleaned}`;
}

/** Convert a JSON Schema / TypeBox parameter schema into a concise TypeScript type string. */
export function jsonSchemaToTs(schema: unknown, indent = 0): string {
	if (!schema || typeof schema !== "object") return "unknown";
	const s = schema as Record<string, unknown>;

	if (Array.isArray(s.enum) && s.enum.length > 0) {
		return s.enum.map((v) => JSON.stringify(v)).join(" | ");
	}
	if ("const" in s && s.const !== undefined) {
		return JSON.stringify(s.const);
	}
	const union = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : undefined;
	if (union && union.length > 0) {
		return union.map((item) => jsonSchemaToTs(item, indent)).join(" | ");
	}

	const type = s.type;
	if (type === "string") return "string";
	if (type === "number" || type === "integer") return "number";
	if (type === "boolean") return "boolean";
	if (type === "null") return "null";
	if (type === "array") {
		const itemTs = s.items ? jsonSchemaToTs(s.items, indent) : "unknown";
		return itemTs.includes("|") ? `(${itemTs})[]` : `${itemTs}[]`;
	}
	if (type === "object" || (s.properties && typeof s.properties === "object")) {
		const props = (s.properties ?? {}) as Record<string, unknown>;
		const required = new Set(
			Array.isArray(s.required) ? s.required.filter((k): k is string => typeof k === "string") : [],
		);
		const entries = Object.entries(props);
		if (entries.length === 0) return "Record<string, unknown>";
		const pad = "  ".repeat(indent + 1);
		const closePad = "  ".repeat(indent);
		const lines = entries.map(([key, propSchema]) => {
			const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
			const opt = required.has(key) ? "" : "?";
			const desc =
				propSchema &&
				typeof propSchema === "object" &&
				typeof (propSchema as { description?: unknown }).description === "string"
					? ` // ${String((propSchema as { description: string }).description)
							.replace(/\s+/g, " ")
							.trim()
							.slice(0, 100)}`
					: "";
			return `${pad}${safeKey}${opt}: ${jsonSchemaToTs(propSchema, indent + 1)};${desc}`;
		});
		return `{\n${lines.join("\n")}\n${closePad}}`;
	}
	if (Array.isArray(type)) {
		return type.map((t) => jsonSchemaToTs({ type: t }, indent)).join(" | ");
	}
	return "unknown";
}

function oneLine(text: string | undefined, max = 140): string {
	if (!text) return "";
	return text.replace(/\s+/g, " ").trim().slice(0, max);
}

export interface ToolContract {
	tool: AgentTool;
	name: string;
	ident: string;
	description: string;
	guidelines: string[];
}

export function normalizeGuidelines(guidelines: readonly string[] | undefined): string[] {
	return [...new Set((guidelines ?? []).map((guideline) => guideline.trim()).filter(Boolean))];
}

export function collectToolContracts(loadout: ToolLoadout, tools: readonly AgentTool[]): ToolContract[] {
	return tools.map((tool) => ({
		tool,
		name: tool.name,
		ident: sanitizeJsIdentifier(tool.name),
		description: tool.description.trim(),
		guidelines: normalizeGuidelines(loadout.getPromptGuidelines(tool.name)),
	}));
}

/**
 * Generate deterministic TypeScript SDK declarations for DeepSeek-style PTC mode.
 * Tools are grouped by namespace (e.g. MCP server) for readability and KV-cache stability.
 */
export function formatToolSdkDeclarations(
	tools: readonly ToolContract[],
	getNamespace: (name: string) => ToolNamespace | undefined,
): string {
	const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
	const groups = new Map<string, { ns?: ToolNamespace; items: ToolContract[] }>();

	for (const tool of sorted) {
		const ns = getNamespace(tool.name);
		const groupKey = ns?.name ?? "";
		let group = groups.get(groupKey);
		if (!group) {
			group = { ns, items: [] };
			groups.set(groupKey, group);
		}
		group.items.push(tool);
	}

	const lines: string[] = ["```ts", "declare const tools: {"];
	for (const [groupKey, group] of groups) {
		if (groupKey) {
			const nsDesc = oneLine(group.ns?.description);
			lines.push(`  // Namespace: ${groupKey}${nsDesc ? ` — ${nsDesc}` : ""}`);
		}
		for (const tool of group.items) {
			const ident = tool.ident;
			if (tool.description || tool.guidelines.length) {
				lines.push("  /**");
				for (const line of tool.description ? tool.description.split("\n") : [])
					lines.push(`   * ${line.replaceAll("*/", "* /")}`);
				for (const guideline of tool.guidelines) {
					for (const [index, line] of guideline.split("\n").entries())
						lines.push(`   * ${index === 0 ? "- " : "  "}${line.replaceAll("*/", "* /")}`);
				}
				lines.push("   */");
			}
			const paramsTs = jsonSchemaToTs(tool.tool.parameters, 1);
			const returnTs = tool.tool.outputSchema ? jsonSchemaToTs(tool.tool.outputSchema, 1) : "unknown";
			lines.push(`  ${ident}(args: ${paramsTs}): Promise<${returnTs}>;`);
		}
	}
	lines.push("};", "```");
	return lines.join("\n");
}

export function codexSignature(tool: AgentTool, patch: boolean, exposed = sanitizeJsIdentifier(tool.name)): string {
	const params = jsonSchemaToTs(tool.parameters, 1);
	const result = tool.outputSchema ? jsonSchemaToTs(tool.outputSchema, 1) : patch ? "string" : "unknown";
	return `${exposed}(args: ${patch ? "string | " : ""}${params}): Promise<${result}>;`;
}

/** Keep MCP discovery entirely in the runtime catalog so connections cannot invalidate the prompt. */
/** Codex's own tools stay fully declared; other large declarations (for example a browser) are listed by name only. */
const FULL_SIGNATURE_TOOLS = new Set([
	"exec_command",
	"write_stdin",
	"apply_patch",
	"view_image",
	"update_plan",
	"read",
	"bash",
	"powershell",
]);
const MAX_INLINE_SIGNATURE_CHARS = 400;

export function formatCodexToolSummary(
	tools: readonly ToolContract[],
	getNamespace: (name: string) => ToolNamespace | undefined,
	builtinPatch?: AgentTool,
): string {
	const regular = tools
		.filter((t) => !mcpNamespace(t.name, getNamespace(t.name)))
		.sort((a, b) => a.name.localeCompare(b.name));
	const lines: string[] = [
		"```ts",
		"declare function notify(value: string | number | boolean | undefined | null): void;",
		"declare const tools: {",
	];
	const deferred: string[] = [];
	for (const tool of regular) {
		const signature = codexSignature(tool.tool, tool.tool === builtinPatch);
		const desc = oneLine(tool.description, 100);
		if (!FULL_SIGNATURE_TOOLS.has(tool.name) && signature.length > MAX_INLINE_SIGNATURE_CHARS) {
			deferred.push(`- ${tool.ident}${desc ? `: ${desc}` : ""}`);
			continue;
		}
		if (desc) lines.push(`  /** ${desc} */`);
		lines.push(`  ${signature}`);
	}
	lines.push("};", "```");
	if (deferred.length)
		lines.push(
			"",
			'Deferred tools, called as tools.NAME(args). Before the first call print the signature, e.g. text(ALL_TOOLS.find(t => t.name === "NAME").signature); never guess arguments:',
			...deferred,
		);
	const guidelines = regular.flatMap((tool) =>
		tool.guidelines.map((guideline) => `- tools.${tool.ident}: ${guideline.replace(/\s*\n\s*/g, " ")}`),
	);
	if (guidelines.length) lines.push("", "Tool guidelines:", ...guidelines);
	return lines.join("\n");
}
