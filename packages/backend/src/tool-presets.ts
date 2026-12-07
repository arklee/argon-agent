import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
	AgentModeInfo,
	AgentPreset,
	AgentPresetMatch,
	AgentPresetPrompt,
	AgentPresetTools,
	MethodParams,
	ModePromptSlot,
	ToolPresetInfo,
} from "@argon/shared";
import { MODEL_FEATURES, toolFeature } from "./model-features.ts";
import { DEFAULT_PREAMBLE_TEXT, PROFILE_TEMPLATES } from "./profile-templates.ts";
import { RequestError } from "./request-error.ts";

export interface ToolPreset extends ToolPresetInfo {
	codemodeMode?: "on" | "only";
}

export { DEFAULT_PREAMBLE_TEXT } from "./profile-templates.ts";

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

const classic: ToolPreset = {
	id: "classic",
	label: "Classic",
	description: "Separate tools (read, bash, edit, write, …)",
	builtin: true,
	mode: "classic",
	owner: "argon",
};

const BUILTIN_PRESETS: readonly ToolPreset[] = [
	classic,
	{
		id: "codemode",
		label: "Codemode",
		description: "Codemode scripts alongside the separate tools",
		builtin: true,
		mode: "codemode",
		owner: "argon",
		codemodeMode: "on",
	},
	{
		id: "codemode_only",
		label: "Codemode only",
		description: "Tools are reached through codemode scripts",
		builtin: true,
		mode: "codemode_only",
		owner: "argon",
		codemodeMode: "only",
	},
	{
		id: "passthrough",
		label: "Managed by extensions",
		description: "Argon leaves tools and system prompt to pi and installed extensions.",
		builtin: true,
		mode: "passthrough",
		owner: "extension",
		unsandboxed: true,
	},
];

const BUILTIN_IDS = new Set(BUILTIN_PRESETS.map((p) => p.id));
const PRESET_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export function isBuiltinPresetId(id: string): boolean {
	return BUILTIN_IDS.has(id);
}

function toPresetInfo(preset: ToolPreset): ToolPresetInfo {
	const info: ToolPresetInfo = {
		id: preset.id,
		label: preset.label,
		description: preset.description,
		...(preset.builtin !== undefined ? { builtin: preset.builtin } : {}),
		...(preset.mode !== undefined ? { mode: preset.mode } : {}),
		...(preset.owner !== undefined ? { owner: preset.owner } : {}),
		...(preset.unsandboxed !== undefined ? { unsandboxed: preset.unsandboxed } : {}),
		...(preset.prompt !== undefined ? { prompt: preset.prompt } : {}),
		...(preset.tools !== undefined ? { tools: preset.tools } : {}),
		...(preset.editTool ? { editTool: preset.editTool } : {}),
		...(preset.features ? { features: preset.features } : {}),
		...(preset.shellTool !== undefined ? { shellTool: preset.shellTool } : {}),
		...(preset.templateId !== undefined ? { templateId: preset.templateId } : {}),
		...(preset.templateVersion !== undefined ? { templateVersion: preset.templateVersion } : {}),
		...(preset.match !== undefined ? { match: preset.match } : {}),
	};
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

function sanitizeMatch(raw: unknown): AgentPresetMatch | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const providers = sanitizeStringArray(obj.providers);
	const models = sanitizeStringArray(obj.models);
	const out: AgentPresetMatch = {};
	if (providers) out.providers = providers;
	if (models) out.models = models;
	return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeAgentPreset(raw: unknown): AgentPreset | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const obj = raw as Record<string, unknown>;
	const id = typeof obj.id === "string" ? obj.id.trim() : "";
	const name = typeof obj.name === "string" ? obj.name.trim() : "";
	const mode = typeof obj.mode === "string" ? obj.mode.trim() : "";
	if (!id || !PRESET_ID_RE.test(id) || BUILTIN_IDS.has(id) || !name || !mode) return undefined;
	const preset: AgentPreset = { id, name, mode };
	if (typeof obj.shellTool === "string") preset.shellTool = obj.shellTool;
	if (typeof obj.templateId === "string") preset.templateId = obj.templateId;
	if (typeof obj.templateVersion === "number" && Number.isInteger(obj.templateVersion) && obj.templateVersion > 0)
		preset.templateVersion = obj.templateVersion;
	if (typeof obj.description === "string" && obj.description.trim()) preset.description = obj.description.trim();
	const prompt = sanitizePrompt(obj.prompt);
	if (prompt) preset.prompt = prompt;
	const tools = sanitizeTools(obj.tools);
	const include = tools?.include ?? [];
	const exclude = tools?.exclude ?? [];
	if (obj.editTool === "edit" || obj.editTool === "apply_patch" || obj.editTool === "none")
		preset.editTool = obj.editTool;
	else if (!("editTool" in obj)) {
		if (include.includes("apply_patch")) preset.editTool = "apply_patch";
		else if (exclude.includes("apply_patch") || include.some((name) => name === "edit" || name === "write"))
			preset.editTool = "edit";
	}
	const features: Record<string, boolean> = {};
	for (const feature of MODEL_FEATURES) {
		if (feature.tools.some((name) => include.includes(name))) features[feature.id] = true;
		if (feature.tools.some((name) => exclude.includes(name))) features[feature.id] = false;
	}
	if (obj.features && typeof obj.features === "object" && !Array.isArray(obj.features))
		for (const [id, value] of Object.entries(obj.features)) if (typeof value === "boolean") features[id] = value;
	if (Object.keys(features).length) preset.features = features;
	const filtered = sanitizeTools({
		include: include.filter((name) => !toolFeature(name)),
		exclude: exclude.filter((name) => !toolFeature(name)),
	});
	if (filtered) preset.tools = filtered;
	const match = sanitizeMatch(obj.match);
	if (match) preset.match = match;
	return preset;
}

export function presetToToolPreset(preset: AgentPreset, modes: readonly AgentModeInfo[] = BUILTIN_MODES): ToolPreset {
	const modeInfo = modes.find((m) => m.id === preset.mode);
	const codemodeMode = preset.mode === "codemode" ? "on" : preset.mode === "codemode_only" ? "only" : undefined;
	const owner: "argon" | "extension" = modeInfo?.ownsTools && modeInfo.promptSlots.length === 0 ? "extension" : "argon";
	return {
		id: preset.id,
		label: preset.name,
		description: preset.description ?? modeInfo?.description ?? "",
		builtin: false,
		mode: preset.mode,
		owner,
		...(modeInfo?.unsandboxed ? { unsandboxed: true } : {}),
		...(codemodeMode ? { codemodeMode } : {}),
		...(preset.prompt ? { prompt: preset.prompt } : {}),
		...(preset.tools ? { tools: preset.tools } : {}),
		...(preset.editTool ? { editTool: preset.editTool } : {}),
		...(preset.features ? { features: preset.features } : {}),
		...(preset.shellTool !== undefined ? { shellTool: preset.shellTool } : {}),
		...(preset.templateId !== undefined ? { templateId: preset.templateId } : {}),
		...(preset.templateVersion !== undefined ? { templateVersion: preset.templateVersion } : {}),
		...(preset.match ? { match: preset.match } : {}),
	};
}

function globMatch(pattern: string, value: string): boolean {
	const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
	return new RegExp(`^${escaped}$`, "i").test(value);
}

export function matchesPresetModel(match: AgentPresetMatch | undefined, provider: string, modelId: string): boolean {
	if (!match) return false;
	const fullId = `${provider}/${modelId}`;
	if (match.providers?.length) {
		if (!match.providers.some((p) => p.toLowerCase() === provider.toLowerCase())) return false;
	}
	if (match.models?.length) {
		if (!match.models.some((pattern) => globMatch(pattern, fullId) || globMatch(pattern, modelId))) return false;
	}
	return Boolean(match.providers?.length || match.models?.length);
}

export class PresetStore {
	private readonly userPresets = new Map<string, AgentPreset>();
	private readonly path: string;
	private writes: Promise<void> = Promise.resolve();

	constructor(argonHome: string) {
		this.path = join(argonHome, "presets.json");
	}

	async load(): Promise<void> {
		this.userPresets.clear();
		try {
			const raw = JSON.parse(await readFile(this.path, "utf8")) as { presets?: unknown[] } | unknown[];
			const items = Array.isArray(raw) ? raw : Array.isArray(raw?.presets) ? raw.presets : [];
			for (const item of items) {
				const preset = sanitizeAgentPreset(item);
				if (preset) this.userPresets.set(preset.id, preset);
			}
		} catch {
			// Missing or unreadable file: start with built-in presets only.
		}
	}

	list(modes: readonly AgentModeInfo[] = BUILTIN_MODES): ToolPresetInfo[] {
		return [
			...BUILTIN_PRESETS.map(toPresetInfo),
			...[...this.userPresets.values()].map((p) => toPresetInfo(presetToToolPreset(p, modes))),
		];
	}

	find(id: unknown, modes: readonly AgentModeInfo[] = BUILTIN_MODES): ToolPreset | undefined {
		if (typeof id !== "string") return undefined;
		const builtin = BUILTIN_PRESETS.find((p) => p.id === id);
		if (builtin) return builtin;
		const user = this.userPresets.get(id);
		return user ? presetToToolPreset(user, modes) : undefined;
	}

	resolve(id: unknown, defaultId?: string, modes: readonly AgentModeInfo[] = BUILTIN_MODES): ToolPreset {
		return (
			this.find(id, modes) ??
			this.find(defaultId, modes) ??
			this.find(this.userPresets.keys().next().value, modes) ??
			classic
		);
	}

	matchForModel(
		provider: string | undefined,
		modelId: string | undefined,
		modes: readonly AgentModeInfo[] = BUILTIN_MODES,
	): ToolPreset | undefined {
		if (!provider || !modelId) return undefined;
		for (const user of this.userPresets.values()) {
			if (matchesPresetModel(user.match, provider, modelId)) return presetToToolPreset(user, modes);
		}
		for (const builtin of BUILTIN_PRESETS) {
			if (matchesPresetModel(builtin.match, provider, modelId)) return builtin;
		}
		return undefined;
	}

	async save(input: AgentPreset, modes: readonly AgentModeInfo[] = BUILTIN_MODES): Promise<ToolPresetInfo> {
		const id = typeof input?.id === "string" ? input.id.trim() : "";
		if (!id || !PRESET_ID_RE.test(id)) {
			throw new RequestError("bad_request", "Preset id must be 1-64 alphanumeric, dash, or underscore characters");
		}
		if (BUILTIN_IDS.has(id)) {
			throw new RequestError("bad_request", `Built-in preset "${id}" cannot be modified`);
		}
		const stored = this.userPresets.get(id);
		const preset = sanitizeAgentPreset({
			...input,
			templateId: stored?.templateId,
			templateVersion: stored?.templateVersion,
			...(!Object.hasOwn(input, "shellTool") && stored?.shellTool !== undefined ? { shellTool: stored.shellTool } : {}),
			...(!Object.hasOwn(input, "editTool") && stored?.editTool ? { editTool: stored.editTool } : {}),
			...(!Object.hasOwn(input, "features") && stored?.features ? { features: stored.features } : {}),
		});
		if (!preset) throw new RequestError("bad_request", "Preset requires a valid id, name, and mode");
		this.userPresets.set(preset.id, preset);
		await this.persist();
		return toPresetInfo(presetToToolPreset(preset, modes));
	}

	async createFromTemplate(
		params: MethodParams<"presets.createFromTemplate">,
		modes: readonly AgentModeInfo[] = BUILTIN_MODES,
	): Promise<ToolPresetInfo> {
		const template = PROFILE_TEMPLATES.find((item) => item.id === params.templateId);
		if (!template) throw new RequestError("not_found", `Unknown profile template: ${params.templateId}`);
		const input = { ...structuredClone(template.defaults), ...params.overrides };
		input.name = params.name ?? params.overrides?.name ?? template.label;
		if (!(template.modeChoices ?? [template.defaults.mode]).includes(input.mode))
			throw new RequestError("bad_request", `Mode ${input.mode} is not allowed for template ${template.id}`);
		const stem =
			input.name
				.toLowerCase()
				.replace(/[^a-z0-9_-]+/g, "-")
				.replace(/^-+|-+$/g, "")
				.slice(0, 56) || "profile";
		let id = params.id && !this.find(params.id) ? params.id : stem;
		for (let suffix = 2; this.find(id); suffix++) id = `${stem}-${suffix}`;
		const preset = sanitizeAgentPreset({ ...input, id, templateId: template.id, templateVersion: template.version });
		if (!preset) throw new RequestError("bad_request", "Profile requires a valid id, name, and mode");
		this.userPresets.set(preset.id, preset);
		await this.persist();
		return toPresetInfo(presetToToolPreset(preset, modes));
	}

	async delete(id: string): Promise<void> {
		if (BUILTIN_IDS.has(id)) {
			throw new RequestError("bad_request", `Built-in preset "${id}" cannot be deleted`);
		}
		if (this.userPresets.has(id) && this.userPresets.size === 1)
			throw new RequestError("bad_request", "The last profile cannot be deleted");
		if (!this.userPresets.delete(id)) {
			throw new RequestError("not_found", `Unknown preset: ${id}`);
		}
		await this.persist();
	}

	private async persist(): Promise<void> {
		const payload = `${JSON.stringify({ presets: [...this.userPresets.values()] }, null, 2)}\n`;
		const write = this.writes.then(async () => {
			await mkdir(dirname(this.path), { recursive: true });
			await writeFile(`${this.path}.tmp`, payload, "utf8");
			await rename(`${this.path}.tmp`, this.path);
		});
		this.writes = write.catch(() => {});
		await write;
	}
}

export function listToolPresets(store?: PresetStore, modes?: readonly AgentModeInfo[]): ToolPresetInfo[] {
	return store ? store.list(modes) : BUILTIN_PRESETS.map(toPresetInfo);
}

export function findToolPreset(
	id: unknown,
	store?: PresetStore,
	modes?: readonly AgentModeInfo[],
): ToolPreset | undefined {
	if (store) return store.find(id, modes);
	return BUILTIN_PRESETS.find((preset) => preset.id === id);
}

export function resolveToolPreset(
	id: unknown,
	defaultId?: string,
	store?: PresetStore,
	modes?: readonly AgentModeInfo[],
): ToolPreset {
	if (store) return store.resolve(id, defaultId, modes);
	return findToolPreset(id) ?? findToolPreset(defaultId) ?? classic;
}
