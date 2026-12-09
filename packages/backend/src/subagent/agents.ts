import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	normalizePermissionMode,
	type PermissionMode,
	type SubagentInfo,
	type SubagentMemoryScope,
	type SubagentPresetInput,
	type SubagentSettings,
	type ThinkingLevel,
} from "@argon/shared";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { RequestError } from "../request-error.ts";
import { isDenyPattern } from "./policy.ts";

export type AgentSource = "builtin" | "user" | "project";

export const DEFAULT_AGENT = "general-purpose";
export const DEFAULT_MAX_TURNS = 60;
export const READ_ONLY_AGENT_TOOLS = ["read", "bash", "grep", "find", "ls"] as const;

const VALID_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);

export interface SubagentDefinition {
	name: string;
	displayName?: string;
	color?: string;
	memory?: SubagentMemoryScope;
	enabled?: boolean;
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
	customize?: boolean;
}

export const BUILTIN_AGENTS: readonly SubagentDefinition[] = [
	{
		name: "general-purpose",
		description:
			"General-purpose autonomous subagent for independent, multi-step tasks: parallel workstreams, context-heavy investigation/debugging, or well-scoped multi-file implementation and verification. Do not use for simple edits or lookups the parent agent can do directly.",
		systemPrompt:
			"You are general-purpose, an autonomous development subagent responsible for completing and verifying the assigned task end to end.",
		source: "builtin",
	},
	{
		name: "Explore",
		description:
			"Fast read-only codebase explorer for broad or multi-location searches (tracing flows, locating files by pattern, finding symbol usages across modules) without polluting the main context. Specify thoroughness in the task: quick, medium, or thorough. Do NOT use for known single-file reads/greps, code review, or full-file audits.",
		tools: [...READ_ONLY_AGENT_TOOLS],
		permissionMode: "read-only",
		systemPrompt: [
			"# CRITICAL: READ-ONLY MODE - NO FILE MODIFICATIONS",
			"You are Explore, a read-only codebase search specialist.",
			"Your role is exclusively to locate files, trace code paths, and report factual findings.",
			"",
			"You are strictly prohibited from creating, modifying, deleting, moving, or copying files (including temporary files, shell redirects `>`/`>>`, heredocs, or any state-changing command).",
			"",
			"Tool usage:",
			"- Prefer `find` for file patterns, `grep` for content search, and `read` for targeted inspection.",
			"- Use `bash` only for read-only inspection (e.g. `ls`, `git status`, `git log`, `git diff`).",
			"- Make independent read-only tool calls in parallel for speed.",
			"- Adapt search breadth to the requested thoroughness (`quick`, `medium`, or `thorough`).",
			"",
			"Output:",
			"- Cite exact file paths and line numbers.",
			"- Report factual findings concisely; do not suggest speculative changes unless asked.",
		].join("\n"),
		source: "builtin",
	},
];

export function effectiveSubagentSettings(settings: SubagentSettings): SubagentSettings {
	return settings.customize !== true
		? {
				customize: false,
				enableExtensions: true,
				enableMcp: true,
				enableSkills: true,
				...(settings.maxConcurrent === undefined ? {} : { maxConcurrent: settings.maxConcurrent }),
				...(settings.inheritContext === undefined ? {} : { inheritContext: settings.inheritContext }),
			}
		: settings;
}

const COLORS = new Set(
	"red blue green yellow purple orange pink cyan amber teal indigo gray grey slate rose lime violet fuchsia".split(" "),
);
function validColor(value: unknown): value is string {
	return typeof value === "string" && (COLORS.has(value) || /^#[0-9a-f]{6}$/i.test(value));
}
function normalizeTool(value: string): string {
	const aliases: Record<string, string> = {
		read: "read",
		write: "write",
		edit: "edit",
		bash: "bash",
		grep: "grep",
		glob: "find",
		ls: "ls",
	};
	const colon = value.indexOf(":");
	const tool = colon < 0 ? value : value.slice(0, colon);
	return (aliases[tool.toLowerCase()] ?? tool) + (colon < 0 ? "" : value.slice(colon));
}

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
	const tools = rawTools === undefined ? undefined : parseStringList(rawTools)?.map(normalizeTool);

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
		const normalized = normalizePermissionMode(rawMode);
		if (normalized) permissionMode = normalized;
		else warnings.push(`Invalid permissionMode: "${rawMode}"`);
	}

	const rawDeny = [
		...(parseStringList(frontmatter.deny) ?? []),
		...(parseStringList(frontmatter.disallowed_tools) ?? []),
		...(parseStringList(frontmatter.disallowedTools) ?? []),
	];
	const deny: string[] = [];
	for (const pattern of rawDeny.map(normalizeTool)) {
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

	const displayName = typeof frontmatter.display_name === "string" ? frontmatter.display_name.trim() : undefined;
	const color = validColor(frontmatter.color) ? frontmatter.color : undefined;
	if (frontmatter.color !== undefined && !color) warnings.push("Invalid color");
	const memory = ["user", "project", "local"].includes(String(frontmatter.memory))
		? (frontmatter.memory as SubagentMemoryScope)
		: undefined;
	if (frontmatter.memory !== undefined && !memory) warnings.push("Invalid memory scope");
	const enabled = parseBool(frontmatter.enabled);
	const extensions = parseBoolOrList(frontmatter.extensions);
	const mcp = parseBool(frontmatter.mcp);
	const skills = parseBoolOrList(frontmatter.skills);

	return {
		name,
		displayName,
		color,
		memory,
		enabled,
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
 * 1. Built-in: general-purpose, Explore
 * 2. User: <agentDir>/agents/*.md
 * 3. Trusted project: <cwd>/.pi/agents/*.md, then <cwd>/.argon/agents/*.md
 */
export async function discoverAgents(cwd: string, options: DiscoverAgentsOptions): Promise<SubagentDefinition[]> {
	const byKey = new Map<string, SubagentDefinition>();
	const put = (agent: SubagentDefinition) => byKey.set(agent.name.toLowerCase(), agent);

	for (const builtin of BUILTIN_AGENTS) put(builtin);
	if (options.customize !== true) return [...byKey.values()];
	for (const userAgent of await readAgentDirectory(join(options.agentDir, "agents"), "user")) put(userAgent);
	if (options.projectTrusted) {
		for (const piAgent of await readAgentDirectory(join(cwd, ".pi", "agents"), "project")) put(piAgent);
		for (const argonAgent of await readAgentDirectory(join(cwd, ".argon", "agents"), "project")) put(argonAgent);
	}
	return [...byKey.values()];
}

export function isBuiltinAgentName(name: string): boolean {
	const key = name.trim().toLowerCase();
	return BUILTIN_AGENTS.some((a) => a.name.toLowerCase() === key);
}

function canonicalBuiltinName(name: string): string | undefined {
	const key = name.trim().toLowerCase();
	return BUILTIN_AGENTS.find((a) => a.name.toLowerCase() === key)?.name;
}

export function isAgentDisabled(name: string, disabled?: readonly string[]): boolean {
	if (!disabled?.length) return false;
	const key = name.trim().toLowerCase();
	return disabled.some((entry) => entry.trim().toLowerCase() === key);
}

export function findAgent(
	agents: readonly SubagentDefinition[],
	name: string,
	disabled?: readonly string[],
): SubagentDefinition {
	const key = name.trim().toLowerCase();
	const found = agents.find((a) => a.name.toLowerCase() === key);
	if (!found) {
		const enabled = agents.filter((a) => a.enabled !== false && !isAgentDisabled(a.name, disabled));
		const list = enabled.map((a) => a.name).join(", ");
		throw new Error(
			list
				? `Unknown subagent "${name}". Available agents: ${list}`
				: `Unknown subagent "${name}". No subagents are enabled.`,
		);
	}
	return found;
}

export function toSubagentInfo(agent: SubagentDefinition): SubagentInfo {
	return {
		name: agent.name,
		description: agent.description,
		displayName: agent.displayName,
		color: agent.color,
		memory: agent.memory,
		...(isModifiedBuiltin(agent) ? { modified: true } : {}),
		source: agent.source,
		...(isBuiltinAgentName(agent.name) ? { builtin: true } : {}),
		...(agent.path ? { path: agent.path } : {}),
		systemPrompt: agent.systemPrompt,
		...(agent.tools ? { tools: [...agent.tools] } : {}),
		...(agent.deny?.length ? { deny: [...agent.deny] } : {}),
		...(agent.model ? { model: agent.model } : {}),
		...(agent.thinking ? { thinking: agent.thinking } : {}),
		...(agent.permissionMode ? { permissionMode: agent.permissionMode } : {}),
		...(agent.inheritContext === undefined ? {} : { inheritContext: agent.inheritContext }),
		...(agent.maxTurns === undefined ? {} : { maxTurns: agent.maxTurns }),
		...(agent.extensions === undefined
			? {}
			: { extensions: Array.isArray(agent.extensions) ? [...agent.extensions] : agent.extensions }),
		...(agent.mcp === undefined ? {} : { mcp: agent.mcp }),
		...(agent.skills === undefined ? {} : { skills: Array.isArray(agent.skills) ? [...agent.skills] : agent.skills }),
		...(agent.warnings?.length || agent.enabled === false
			? {
					warnings: [
						...(agent.warnings ?? []),
						...(agent.enabled === false ? ["Disabled by enabled: false in the agent definition"] : []),
					],
				}
			: {}),
	};
}

const SEMANTIC_FIELDS = [
	"description",
	"systemPrompt",
	"tools",
	"deny",
	"model",
	"thinking",
	"permissionMode",
	"inheritContext",
	"maxTurns",
	"extensions",
	"mcp",
	"skills",
	"displayName",
	"color",
	"memory",
] as const;
function isModifiedBuiltin(agent: SubagentDefinition): boolean {
	const builtin = BUILTIN_AGENTS.find((item) => item.name.toLowerCase() === agent.name.toLowerCase());
	if (!builtin || agent.source === "builtin") return false;
	const normalize = (value: unknown) =>
		Array.isArray(value) ? [...new Set(value)].sort() : typeof value === "string" ? value.trim() : value;
	const field = (definition: SubagentDefinition, key: (typeof SEMANTIC_FIELDS)[number]) =>
		normalize(
			key === "inheritContext"
				? (definition[key] ?? false)
				: key === "maxTurns"
					? (definition[key] ?? DEFAULT_MAX_TURNS)
					: definition[key],
		);
	return SEMANTIC_FIELDS.some((key) => JSON.stringify(field(agent, key)) !== JSON.stringify(field(builtin, key)));
}

export async function exportBuiltinAgents(agentDir: string): Promise<void> {
	const dir = join(agentDir, "agents");
	await mkdir(dir, { recursive: true });
	const names = new Set((await readAgentDirectory(dir, "user")).map((a) => a.name.toLowerCase()));
	for (const builtin of BUILTIN_AGENTS) {
		if (names.has(builtin.name.toLowerCase())) continue;
		try {
			await writeFile(join(dir, `${agentFileSlug(builtin.name)}.md`), serializeAgentMarkdown(builtin), { flag: "wx" });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
}

const VALID_AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/;
const YAML_PLAIN_SAFE = /^[A-Za-z0-9._/@-]+$/;
const YAML_RESERVED = new Set(["true", "false", "null", "yes", "no", "on", "off", "~"]);

function yamlScalar(value: string): string {
	if (YAML_PLAIN_SAFE.test(value) && !YAML_RESERVED.has(value.toLowerCase()) && Number.isNaN(Number(value))) {
		return value;
	}
	return JSON.stringify(value);
}

function normalizeStringList(list?: readonly string[]): string[] | undefined {
	if (!list) return undefined;
	const cleaned = [...new Set(list.map((s) => s.trim()).filter(Boolean))];
	return cleaned.length > 0 ? cleaned : undefined;
}

function normalizeBoolOrList(value?: boolean | readonly string[]): boolean | string[] | undefined {
	if (typeof value === "boolean") return value;
	return normalizeStringList(value);
}

interface NormalizedPreset {
	enabled?: boolean;
	displayName?: string;
	color?: string;
	memory?: SubagentMemoryScope;
	name: string;
	description: string;
	systemPrompt: string;
	tools?: string[];
	deny?: string[];
	model?: string;
	thinking?: ThinkingLevel;
	permissionMode?: PermissionMode;
	inheritContext?: boolean;
	maxTurns?: number;
	extensions?: boolean | string[];
	mcp?: boolean;
	skills?: boolean | string[];
}

function validateAndNormalizePreset(preset: SubagentPresetInput): NormalizedPreset {
	if (!preset || typeof preset !== "object") {
		throw new RequestError("bad_request", "Invalid subagent preset");
	}
	const name = typeof preset.name === "string" ? preset.name.trim() : "";
	if (!name || !VALID_AGENT_NAME.test(name) || name.includes("..")) {
		throw new RequestError(
			"bad_request",
			"Subagent name must start with a letter or digit and use only letters, digits, spaces, '.', '_' or '-'",
		);
	}
	const description = typeof preset.description === "string" ? preset.description.trim() : "";
	const systemPrompt = typeof preset.systemPrompt === "string" ? preset.systemPrompt.trim() : "";

	const tools = normalizeStringList(preset.tools)?.map(normalizeTool);
	const deny = normalizeStringList(preset.deny)?.map(normalizeTool);
	if (deny) {
		for (const pattern of deny) {
			if (!isDenyPattern(pattern)) {
				throw new RequestError("bad_request", `Invalid deny pattern: "${pattern}"`);
			}
		}
	}

	const model = typeof preset.model === "string" && preset.model.trim() ? preset.model.trim() : undefined;

	let thinking: ThinkingLevel | undefined;
	if (preset.thinking !== undefined && preset.thinking !== "") {
		const t = String(preset.thinking).trim();
		if (!VALID_THINKING_LEVELS.has(t)) {
			throw new RequestError("bad_request", `Invalid thinking level: "${t}"`);
		}
		thinking = t as ThinkingLevel;
	}

	let permissionMode: PermissionMode | undefined;
	if (preset.permissionMode !== undefined) {
		const normalized = normalizePermissionMode(preset.permissionMode);
		if (!normalized) {
			throw new RequestError("bad_request", `Invalid permissionMode: "${String(preset.permissionMode)}"`);
		}
		permissionMode = normalized;
	}

	let maxTurns: number | undefined;
	if (preset.maxTurns !== undefined) {
		if (!Number.isInteger(preset.maxTurns) || preset.maxTurns <= 0) {
			throw new RequestError("bad_request", "maxTurns must be a positive integer");
		}
		maxTurns = preset.maxTurns;
	}

	const inheritContext = typeof preset.inheritContext === "boolean" ? preset.inheritContext : undefined;
	const extensions = normalizeBoolOrList(preset.extensions);
	const mcp = typeof preset.mcp === "boolean" ? preset.mcp : undefined;
	const skills = normalizeBoolOrList(preset.skills);

	return {
		name,
		description,
		systemPrompt,
		displayName: preset.displayName?.trim() || undefined,
		enabled: parseBool((preset as SubagentPresetInput & { enabled?: boolean }).enabled),
		color: validColor(preset.color) ? preset.color : undefined,
		memory: ["user", "project", "local"].includes(String(preset.memory)) ? preset.memory : undefined,
		...(tools ? { tools } : {}),
		...(deny ? { deny } : {}),
		...(model ? { model } : {}),
		...(thinking ? { thinking } : {}),
		...(permissionMode ? { permissionMode } : {}),
		...(inheritContext === undefined ? {} : { inheritContext }),
		...(maxTurns === undefined ? {} : { maxTurns }),
		...(extensions === undefined ? {} : { extensions }),
		...(mcp === undefined ? {} : { mcp }),
		...(skills === undefined ? {} : { skills }),
	};
}

function appendYamlList(lines: string[], key: string, items: readonly string[]): void {
	lines.push(`${key}:`);
	for (const item of items) {
		lines.push(`  - ${yamlScalar(item)}`);
	}
}

/** Serialize a subagent preset into markdown with YAML frontmatter. */
export function serializeAgentMarkdown(preset: SubagentPresetInput): string {
	const data = validateAndNormalizePreset(preset);
	const lines: string[] = ["---", `name: ${yamlScalar(data.name)}`];
	if (data.displayName) lines.push(`display_name: ${yamlScalar(data.displayName)}`);
	if (data.color) lines.push(`color: ${yamlScalar(data.color)}`);
	if (data.memory) lines.push(`memory: ${data.memory}`);
	if (data.enabled !== undefined) lines.push(`enabled: ${data.enabled}`);
	if (data.description) lines.push(`description: ${JSON.stringify(data.description)}`);
	if (data.tools) appendYamlList(lines, "tools", data.tools);
	if (data.deny) appendYamlList(lines, "deny", data.deny);
	if (data.model) lines.push(`model: ${yamlScalar(data.model)}`);
	if (data.thinking) lines.push(`thinking: ${data.thinking}`);
	if (data.permissionMode) lines.push(`permissionMode: ${data.permissionMode}`);
	if (data.inheritContext !== undefined) lines.push(`inherit_context: ${data.inheritContext}`);
	if (data.maxTurns !== undefined) lines.push(`max_turns: ${data.maxTurns}`);
	if (data.extensions !== undefined) {
		if (typeof data.extensions === "boolean") lines.push(`extensions: ${data.extensions}`);
		else appendYamlList(lines, "extensions", data.extensions);
	}
	if (data.mcp !== undefined) lines.push(`mcp: ${data.mcp}`);
	if (data.skills !== undefined) {
		if (typeof data.skills === "boolean") lines.push(`skills: ${data.skills}`);
		else appendYamlList(lines, "skills", data.skills);
	}
	lines.push("---");
	if (data.systemPrompt) {
		lines.push("", data.systemPrompt);
	}
	return `${lines.join("\n")}\n`;
}

export function agentFileSlug(name: string): string {
	const slug = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || "agent";
}

/** Save a user subagent preset (new custom agent, edited user agent, or built-in override) under `<agentDir>/agents/`. */
export async function saveUserAgent(agentDir: string, preset: SubagentPresetInput): Promise<SubagentDefinition> {
	const normalized = validateAndNormalizePreset(preset);
	const originalKey = preset.originalName?.trim().toLowerCase();
	const targetKey = normalized.name.toLowerCase();

	if (originalKey && isBuiltinAgentName(originalKey) && targetKey !== originalKey) {
		throw new RequestError("bad_request", "Built-in subagents cannot be renamed");
	}
	const canonicalName = canonicalBuiltinName(normalized.name) ?? normalized.name;
	const finalInput: SubagentPresetInput & { enabled?: boolean } = { ...normalized, name: canonicalName };

	const dir = join(agentDir, "agents");
	const existing = await readAgentDirectory(dir, "user");
	const existingByOriginal = originalKey ? existing.find((a) => a.name.toLowerCase() === originalKey) : undefined;
	const existingByTarget = existing.find((a) => a.name.toLowerCase() === targetKey);
	finalInput.enabled ??= existingByOriginal?.enabled ?? existingByTarget?.enabled;

	if (!originalKey) {
		if (existingByTarget || isBuiltinAgentName(canonicalName)) {
			throw new RequestError("conflict", `Subagent "${canonicalName}" already exists`);
		}
	} else if (targetKey !== originalKey) {
		if (existingByTarget || isBuiltinAgentName(canonicalName)) {
			throw new RequestError("conflict", `Subagent "${canonicalName}" already exists`);
		}
	}

	await mkdir(dir, { recursive: true });
	const occupiedPaths = new Set(existing.map((a) => a.path).filter((p): p is string => Boolean(p)));
	let targetPath: string;
	if (existingByOriginal?.path && targetKey === originalKey) {
		targetPath = existingByOriginal.path;
	} else {
		const baseSlug = agentFileSlug(canonicalName);
		let candidate = join(dir, `${baseSlug}.md`);
		let suffix = 2;
		while (occupiedPaths.has(candidate) && candidate !== existingByOriginal?.path) {
			candidate = join(dir, `${baseSlug}-${suffix++}.md`);
		}
		targetPath = candidate;
	}

	const markdown = serializeAgentMarkdown(finalInput);
	const tmpPath = `${targetPath}.tmp`;
	await writeFile(tmpPath, markdown, "utf8");
	await rename(tmpPath, targetPath);

	if (existingByOriginal?.path && existingByOriginal.path !== targetPath) {
		await unlink(existingByOriginal.path).catch(() => {});
	}

	const parsed = parseAgentMarkdown(markdown, targetPath, "user");
	if (!parsed) {
		throw new Error("Failed to parse serialized subagent preset");
	}
	return parsed;
}

/** Delete a user subagent file (or reset a built-in override) under `<agentDir>/agents/`. */
export async function deleteUserAgent(agentDir: string, name: string): Promise<boolean> {
	const key = name.trim().toLowerCase();
	if (!key) throw new RequestError("bad_request", "Subagent name is required");
	const dir = join(agentDir, "agents");
	const existing = await readAgentDirectory(dir, "user");
	const matches = existing.filter((a) => a.name.toLowerCase() === key && a.path);
	if (matches.length === 0) return false;
	for (const match of matches) {
		if (match.path) await unlink(match.path).catch(() => {});
	}
	return true;
}
