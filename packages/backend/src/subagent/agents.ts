import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { PermissionMode, SubagentInfo, ThinkingLevel } from "@argon/shared";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { isDenyPattern } from "./policy.ts";

export type AgentSource = "builtin" | "user" | "project";

export const DEFAULT_AGENT = "general-purpose";
export const DEFAULT_MAX_TURNS = 30;
export const READ_ONLY_AGENT_TOOLS = ["read", "bash", "grep", "find", "ls"] as const;

const VALID_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);

export interface SubagentDefinition {
	name: string;
	description: string;
	/** Tool allowlist. Undefined means all available tools. */
	tools?: string[];
	/** Denied tools or `tool: pattern` rules. */
	deny?: string[];
	model?: string;
	thinking?: ThinkingLevel;
	permissionMode?: PermissionMode;
	inheritContext?: boolean;
	maxTurns?: number;
	/** Override global setting: true (all), false (none), or allowlist of extension names. */
	extensions?: boolean | string[];
	/** Override global setting: whether to load MCP servers. */
	mcp?: boolean;
	/** Override global setting: true (all), false (none), or allowlist of skill names. */
	skills?: boolean | string[];
	systemPrompt: string;
	source: AgentSource;
	path?: string;
	warnings?: string[];
}

export interface DiscoverAgentsOptions {
	agentDir: string;
	projectTrusted: boolean;
}

const BUILTIN_AGENTS: readonly SubagentDefinition[] = [
	{
		name: "general-purpose",
		description:
			"General-purpose subagent for multi-step implementation, refactoring, debugging, and verification tasks.",
		systemPrompt:
			"You are general-purpose, an autonomous development subagent responsible for implementing and verifying the assigned task.",
		source: "builtin",
	},
	{
		name: "Explore",
		description:
			"Fast read-only codebase explorer for locating files, tracing symbols, and answering structural questions without modifying anything.",
		tools: [...READ_ONLY_AGENT_TOOLS],
		systemPrompt: [
			"You are Explore, a read-only codebase search specialist.",
			"Use bash only for read-only inspection; do not modify files or repository state.",
			"Your role is exclusively to locate files, trace code paths, and report factual findings.",
			"Prefer find for file patterns, grep for content search, and read for targeted inspection.",
			"Cite exact file paths and line numbers. Do not suggest speculative changes unless asked.",
		].join("\n"),
		source: "builtin",
	},
	{
		name: "Plan",
		description:
			"Read-only software architect for exploring the codebase and designing concrete, step-by-step implementation plans.",
		tools: [...READ_ONLY_AGENT_TOOLS],
		systemPrompt: [
			"You are Plan, a read-only software architect and planning specialist.",
			"Use bash only for read-only inspection; do not modify files or repository state.",
			"Explore the relevant parts of the codebase thoroughly, consider trade-offs, and produce a concrete step-by-step implementation plan.",
			"End your report with a short list of the critical files to create or modify and why.",
		].join("\n"),
		source: "builtin",
	},
];

function parseStringList(raw: unknown): string[] | undefined {
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!trimmed) return undefined;
		const inner = trimmed.startsWith("[") && trimmed.endsWith("]") ? trimmed.slice(1, -1) : trimmed;
		const list = inner
			.split(",")
			.map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
			.filter(Boolean);
		return list.length > 0 ? list : undefined;
	}
	if (Array.isArray(raw)) {
		const list = raw
			.map((item) => {
				if (typeof item === "string") return item.trim();
				// Unquoted YAML `- bash: rm *` parses as `{ bash: "rm *" }`; normalize back to `bash: rm *`.
				if (item && typeof item === "object" && !Array.isArray(item)) {
					const entries = Object.entries(item as Record<string, unknown>);
					if (entries.length === 1 && typeof entries[0]![1] === "string") {
						return `${entries[0]![0].trim()}: ${entries[0]![1].trim()}`;
					}
				}
				return "";
			})
			.filter(Boolean);
		return list.length > 0 ? list : undefined;
	}
	return undefined;
}

function parseBoolOrList(raw: unknown): boolean | string[] | undefined {
	if (typeof raw === "boolean") return raw;
	if (typeof raw === "string") {
		const lower = raw.trim().toLowerCase();
		if (lower === "true") return true;
		if (lower === "false") return false;
	}
	return parseStringList(raw);
}

function parseBool(raw: unknown): boolean | undefined {
	if (typeof raw === "boolean") return raw;
	if (typeof raw === "string") {
		const lower = raw.trim().toLowerCase();
		if (lower === "true") return true;
		if (lower === "false") return false;
	}
	return undefined;
}

/** Parse a markdown subagent definition with YAML frontmatter. */
export function parseAgentMarkdown(
	content: string,
	path?: string,
	source: AgentSource = "user",
): SubagentDefinition | null {
	if (!content.trimStart().startsWith("---")) return null;
	let frontmatter: Record<string, unknown>;
	let body: string;
	try {
		const parsed = parseFrontmatter<Record<string, unknown>>(content);
		frontmatter = parsed.frontmatter ?? {};
		body = parsed.body.trim();
	} catch {
		return null;
	}
	const name = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
	if (!name) return null;

	const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
	const warnings: string[] = [];

	const rawTools = frontmatter.tools;
	const tools = rawTools === undefined ? undefined : parseStringList(rawTools);

	const rawModel = typeof frontmatter.model === "string" ? frontmatter.model.trim() : "";
	const model = rawModel || undefined;

	const rawThinking = typeof frontmatter.thinking === "string" ? frontmatter.thinking.trim() : "";
	let thinking: ThinkingLevel | undefined;
	if (rawThinking) {
		if (VALID_THINKING_LEVELS.has(rawThinking)) thinking = rawThinking as ThinkingLevel;
		else warnings.push(`Invalid thinking level: "${rawThinking}"`);
	}

	const rawMode =
		typeof frontmatter.permissionMode === "string"
			? frontmatter.permissionMode.trim()
			: typeof frontmatter.permission_mode === "string"
				? frontmatter.permission_mode.trim()
				: "";
	let permissionMode: PermissionMode | undefined;
	if (rawMode) {
		if (rawMode === "ask" || rawMode === "auto") permissionMode = rawMode;
		else if (rawMode === "default") permissionMode = "ask";
		else if (rawMode === "fullAccess") permissionMode = "auto";
		else warnings.push(`Invalid permissionMode: "${rawMode}"`);
	}

	const rawDeny = [
		...(parseStringList(frontmatter.deny) ?? []),
		...(parseStringList(frontmatter.disallowed_tools) ?? []),
		...(parseStringList(frontmatter.disallowedTools) ?? []),
	];
	const deny: string[] = [];
	for (const pattern of rawDeny) {
		if (isDenyPattern(pattern)) deny.push(pattern);
		else warnings.push(`Invalid deny pattern: "${pattern}"`);
	}

	const inheritContext = parseBool(frontmatter.inherit_context ?? frontmatter.inheritContext);
	const rawMaxTurns = frontmatter.max_turns ?? frontmatter.maxTurns;
	let maxTurns: number | undefined;
	if (rawMaxTurns !== undefined) {
		const n = typeof rawMaxTurns === "number" ? rawMaxTurns : Number(rawMaxTurns);
		if (Number.isInteger(n) && n > 0) maxTurns = n;
		else warnings.push(`Invalid maxTurns: "${String(rawMaxTurns)}"`);
	}

	const extensions = parseBoolOrList(frontmatter.extensions);
	const mcp = parseBool(frontmatter.mcp);
	const skills = parseBoolOrList(frontmatter.skills);

	return {
		name,
		description,
		...(tools ? { tools } : {}),
		...(deny.length > 0 ? { deny } : {}),
		...(model ? { model } : {}),
		...(thinking ? { thinking } : {}),
		...(permissionMode ? { permissionMode } : {}),
		...(inheritContext === undefined ? {} : { inheritContext }),
		...(maxTurns === undefined ? {} : { maxTurns }),
		...(extensions === undefined ? {} : { extensions }),
		...(mcp === undefined ? {} : { mcp }),
		...(skills === undefined ? {} : { skills }),
		systemPrompt: body,
		source,
		...(path ? { path } : {}),
		...(warnings.length > 0 ? { warnings } : {}),
	};
}

async function readAgentDirectory(dir: string, source: AgentSource): Promise<SubagentDefinition[]> {
	let entries: Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const agents: SubagentDefinition[] = [];
	for (const entry of entries
		.filter((item) => item.isFile() && item.name.endsWith(".md"))
		.sort((a, b) => a.name.localeCompare(b.name))) {
		const path = join(dir, entry.name);
		try {
			const agent = parseAgentMarkdown(await readFile(path, "utf8"), path, source);
			if (agent) agents.push(agent);
		} catch {
			// Malformed optional agent files must not block discovery.
		}
	}
	return agents;
}

/**
 * Discover subagents in precedence order (later overrides earlier, case-insensitive):
 * 1. Built-in: general-purpose, Explore, Plan
 * 2. User: <agentDir>/agents/*.md
 * 3. Trusted project: <cwd>/.pi/agents/*.md, then <cwd>/.argon/agents/*.md
 */
export async function discoverAgents(cwd: string, options: DiscoverAgentsOptions): Promise<SubagentDefinition[]> {
	const byKey = new Map<string, SubagentDefinition>();
	const put = (agent: SubagentDefinition) => byKey.set(agent.name.toLowerCase(), agent);

	for (const builtin of BUILTIN_AGENTS) put(builtin);
	for (const userAgent of await readAgentDirectory(join(options.agentDir, "agents"), "user")) put(userAgent);
	if (options.projectTrusted) {
		for (const piAgent of await readAgentDirectory(join(cwd, ".pi", "agents"), "project")) put(piAgent);
		for (const argonAgent of await readAgentDirectory(join(cwd, ".argon", "agents"), "project")) put(argonAgent);
	}
	return [...byKey.values()];
}

export function findAgent(agents: readonly SubagentDefinition[], name: string): SubagentDefinition {
	const key = name.trim().toLowerCase();
	const found = agents.find((a) => a.name.toLowerCase() === key);
	if (!found) {
		throw new Error(`Unknown subagent "${name}". Available agents: ${agents.map((a) => a.name).join(", ")}`);
	}
	return found;
}

export function toSubagentInfo(agent: SubagentDefinition): SubagentInfo {
	return {
		name: agent.name,
		description: agent.description,
		source: agent.source,
		...(agent.path ? { path: agent.path } : {}),
		...(agent.tools ? { tools: [...agent.tools] } : {}),
		...(agent.model ? { model: agent.model } : {}),
		...(agent.thinking ? { thinking: agent.thinking } : {}),
		...(agent.inheritContext === undefined ? {} : { inheritContext: agent.inheritContext }),
		...(agent.maxTurns === undefined ? {} : { maxTurns: agent.maxTurns }),
		...(agent.warnings?.length ? { warnings: [...agent.warnings] } : {}),
	};
}
