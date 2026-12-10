import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
	AgentConfig,
	AgentConfigInfo,
	AgentModeInfo,
	AgentPresetPrompt,
	AgentPresetTools,
	MethodParams,
	ModePromptSlot,
} from "@argon/shared";
import { MODEL_FEATURES, toolFeature } from "./model-features.ts";
import { BUILTIN_PRESETS, DEFAULT_PREAMBLE_TEXT, defaultAgentConfig } from "./presets.ts";
import { RequestError } from "./request-error.ts";

export interface ResolvedAgentConfig extends AgentConfigInfo {
	codemodeMode?: "on" | "only";
}

export { DEFAULT_PREAMBLE_TEXT } from "./presets.ts";

export const STANDARD_PROMPT_SLOTS: readonly ModePromptSlot[] = [
	{
		id: "preamble",
		label: "System prompt",
		description: "Replaces pi's default opening instructions while keeping AGENTS.md, skills, and tool guidelines.",
		target: "customPrompt",
		defaultText: DEFAULT_PREAMBLE_TEXT,
	},
	{
		id: "append",
		label: "Additional instructions",
		description: "Appended before project context and skills.",
		target: "append",
	},
];

export const BUILTIN_MODES: readonly AgentModeInfo[] = [
	{
		id: "classic",
		label: "Classic",
		description: "Separate tools (read, bash, edit, write, …)",
		builtin: true,
		promptSlots: [...STANDARD_PROMPT_SLOTS],
		allowForcePrompt: true,
	},
	{
		id: "codemode",
		label: "Codemode",
		description: "Codemode scripts alongside the separate tools",
		builtin: true,
		requiredTools: ["codemode"],
		promptSlots: [...STANDARD_PROMPT_SLOTS],
		allowForcePrompt: true,
	},
	{
		id: "codemode_only",
		label: "Codemode only",
		description: "Tools are reached through codemode scripts",
		builtin: true,
		requiredTools: ["codemode"],
		promptSlots: [...STANDARD_PROMPT_SLOTS],
		allowForcePrompt: true,
	},
	{
		id: "codex_vm",
		label: "Codex VM",
		description: "JS/TS VM with Codex-style exec/wait and folded MCP tools",
		builtin: true,
		requiredTools: ["exec", "wait"],
		promptSlots: [...STANDARD_PROMPT_SLOTS],
		allowForcePrompt: true,
	},
	{
		id: "ptc",
		label: "PTC (Programmatic Tool Calling)",
		description: "TypeScript VM with single run_code entry and generated SDK",
		builtin: true,
		requiredTools: ["run_code"],
		promptSlots: [...STANDARD_PROMPT_SLOTS],
		allowForcePrompt: true,
	},
	{
		id: "passthrough",
		label: "Managed by extensions",
		description: "Argon leaves tools and system prompt to pi and installed extensions.",
		builtin: true,
		ownsTools: true,
		promptSlots: [],
		allowForcePrompt: false,
		unsandboxed: true,
	},
];

const LEGACY_BUILTIN_MODES = new Set(["classic", "codemode", "codemode_only", "passthrough"]);

function toConfigInfo(config: ResolvedAgentConfig): AgentConfigInfo {
	const { codemodeMode: _ignored, ...info } = config;
	return info;
}

function sanitizeStringArray(raw: unknown): string[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out.length > 0 ? out : undefined;
}

function sanitizePrompt(raw: unknown): AgentPresetPrompt | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const out: AgentPresetPrompt = {};
	if (obj.slots && typeof obj.slots === "object" && !Array.isArray(obj.slots)) {
		const slots: Record<string, string> = {};
		for (const [k, v] of Object.entries(obj.slots as Record<string, unknown>)) {
			if (typeof v === "string" && v.trim()) slots[k] = v;
		}
		if (Object.keys(slots).length > 0) out.slots = slots;
	}
	if (typeof obj.force === "string" && obj.force.trim()) out.force = obj.force;
	return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeTools(raw: unknown): AgentPresetTools | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const include = sanitizeStringArray(obj.include);
	const exclude = sanitizeStringArray(obj.exclude);
	const out: AgentPresetTools = {};
	if (include) out.include = include;
	if (exclude) out.exclude = exclude;
	return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeAgentConfig(raw: unknown): AgentConfig | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const mode = typeof obj.mode === "string" ? obj.mode.trim() : "";
	if (!mode) return undefined;
	const config: AgentConfig = { mode };
	if (obj.vmStateMode === "persistent" || obj.vmStateMode === "per-call") config.vmStateMode = obj.vmStateMode;
	if (typeof obj.shellTool === "string" && obj.shellTool.trim()) config.shellTool = obj.shellTool.trim();
	const presetId =
		typeof obj.presetId === "string" ? obj.presetId : typeof obj.templateId === "string" ? obj.templateId : undefined;
	if (presetId?.trim()) config.presetId = presetId.trim();
	const presetVersion =
		typeof obj.presetVersion === "number"
			? obj.presetVersion
			: typeof obj.templateVersion === "number"
				? obj.templateVersion
				: undefined;
	if (presetVersion !== undefined && Number.isInteger(presetVersion) && presetVersion > 0) {
		config.presetVersion = presetVersion;
	}
	const prompt = sanitizePrompt(obj.prompt);
	if (prompt) config.prompt = prompt;
	const tools = sanitizeTools(obj.tools);
	const include = tools?.include ?? [];
	const exclude = tools?.exclude ?? [];
	if (obj.editTool === "auto" || obj.editTool === "edit" || obj.editTool === "apply_patch" || obj.editTool === "none") {
		config.editTool = obj.editTool;
	} else if (!("editTool" in obj)) {
		if (include.includes("apply_patch")) config.editTool = "apply_patch";
		else if (exclude.includes("apply_patch") || include.some((name) => name === "edit" || name === "write")) {
			config.editTool = "edit";
		}
	}
	const features: Record<string, boolean> = {};
	for (const feature of MODEL_FEATURES) {
		if (feature.tools.some((name) => include.includes(name))) features[feature.id] = true;
		if (feature.tools.some((name) => exclude.includes(name))) features[feature.id] = false;
	}
	if (obj.features && typeof obj.features === "object" && !Array.isArray(obj.features)) {
		for (const [id, value] of Object.entries(obj.features)) {
			if (id !== "plan-mode" && typeof value === "boolean") features[id] = value;
		}
	}
	if (Object.keys(features).length) config.features = features;
	const filtered = sanitizeTools({
		include: include.filter((name) => !toolFeature(name)),
		exclude: exclude.filter((name) => !toolFeature(name)),
	});
	if (filtered) config.tools = filtered;
	return config;
}

export function resolveAgentConfig(
	config: AgentConfig,
	modes: readonly AgentModeInfo[] = BUILTIN_MODES,
): ResolvedAgentConfig {
	const modeInfo = modes.find((m) => m.id === config.mode);
	const codemodeMode = config.mode === "codemode" ? "on" : config.mode === "codemode_only" ? "only" : undefined;
	const owner: "argon" | "extension" = modeInfo?.ownsTools && modeInfo.promptSlots.length === 0 ? "extension" : "argon";
	return {
		...config,
		owner,
		...(modeInfo?.unsandboxed ? { unsandboxed: true } : {}),
		...(codemodeMode ? { codemodeMode } : {}),
	};
}

export class AgentConfigStore {
	private current: AgentConfig = defaultAgentConfig();
	private stored = false;
	private readonly path: string;
	private readonly legacyPath: string;
	private writes: Promise<void> = Promise.resolve();

	constructor(argonHome: string) {
		this.path = join(argonHome, "agent-config.json");
		this.legacyPath = join(argonHome, "presets.json");
	}

	hasStoredConfig(): boolean {
		return this.stored;
	}

	async load(legacyDefaultId?: string): Promise<void> {
		this.stored = false;
		try {
			const raw = JSON.parse(await readFile(this.path, "utf8")) as { config?: unknown };
			const parsed = sanitizeAgentConfig(raw?.config ?? raw);
			if (parsed) {
				this.current = parsed;
				this.stored = true;
				return;
			}
		} catch {
			// Fall through to legacy migration or default.
		}

		// Old default: a user profile id from presets.json, or a legacy built-in id that names a mode. Fall back to
		// the first stored profile only when the old default resolves to neither.
		let items: unknown[] = [];
		try {
			const raw = JSON.parse(await readFile(this.legacyPath, "utf8")) as { presets?: unknown[] } | unknown[];
			items = Array.isArray(raw) ? raw : Array.isArray(raw?.presets) ? raw.presets : [];
		} catch {
			// No legacy presets.json.
		}
		const match =
			legacyDefaultId !== undefined
				? items.find((item) => item && typeof item === "object" && (item as { id?: unknown }).id === legacyDefaultId)
				: undefined;
		const migrated =
			(match ? sanitizeAgentConfig(match) : undefined) ??
			(legacyDefaultId && LEGACY_BUILTIN_MODES.has(legacyDefaultId) ? { mode: legacyDefaultId } : undefined) ??
			(items[0] ? sanitizeAgentConfig(items[0]) : undefined);

		if (migrated) {
			this.current = migrated;
			this.stored = true;
			await this.persist().catch(() => {});
		} else {
			this.current = defaultAgentConfig();
		}
	}

	get(modes: readonly AgentModeInfo[] = BUILTIN_MODES): ResolvedAgentConfig {
		return resolveAgentConfig(this.current, modes);
	}

	getInfo(modes: readonly AgentModeInfo[] = BUILTIN_MODES): AgentConfigInfo {
		return toConfigInfo(this.get(modes));
	}

	async save(input: AgentConfig, modes: readonly AgentModeInfo[] = BUILTIN_MODES): Promise<AgentConfigInfo> {
		const stored = this.current;
		const config = sanitizeAgentConfig({
			...input,
			...(!Object.hasOwn(input, "presetId") && stored.presetId !== undefined ? { presetId: stored.presetId } : {}),
			...(!Object.hasOwn(input, "presetVersion") && stored.presetVersion !== undefined
				? { presetVersion: stored.presetVersion }
				: {}),
		});
		if (!config) throw new RequestError("bad_request", "Agent configuration requires a valid mode");
		this.current = config;
		this.stored = true;
		await this.persist();
		return this.getInfo(modes);
	}

	async applyPreset(
		params: MethodParams<"presets.apply">,
		modes: readonly AgentModeInfo[] = BUILTIN_MODES,
	): Promise<AgentConfigInfo> {
		const preset = BUILTIN_PRESETS.find((item) => item.id === params.presetId);
		if (!preset) throw new RequestError("not_found", `Unknown preset: ${params.presetId}`);
		const input = { ...structuredClone(preset.defaults), ...params.overrides };
		// `defaults.mode` is only the preset's default; `modeChoices`, when given, is the one restriction.
		if (!modes.some((mode) => mode.id === input.mode)) {
			throw new RequestError("bad_request", `Unknown mode: ${input.mode}`);
		}
		if (preset.modeChoices && !preset.modeChoices.includes(input.mode)) {
			throw new RequestError("bad_request", `Mode ${input.mode} is not allowed for preset ${preset.id}`);
		}
		const config = sanitizeAgentConfig({
			...input,
			presetId: preset.id,
			presetVersion: preset.version,
		});
		if (!config) throw new RequestError("bad_request", "Agent configuration requires a valid mode");
		this.current = config;
		this.stored = true;
		await this.persist();
		return this.getInfo(modes);
	}

	private async persist(): Promise<void> {
		const payload = `${JSON.stringify({ config: this.current }, null, 2)}\n`;
		const write = this.writes.then(async () => {
			await mkdir(dirname(this.path), { recursive: true });
			await writeFile(`${this.path}.tmp`, payload, "utf8");
			await rename(`${this.path}.tmp`, this.path);
		});
		this.writes = write.catch(() => {});
		await write;
	}
}
