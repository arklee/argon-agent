import type {
	AgentModeInfo,
	AgentPreset,
	ModelFeatureInfo,
	PresetEditTool,
	PresetShellTool,
	ProfileTemplateInfo,
	ToolPresetInfo,
} from "@argon/shared";
import type { t as translate } from "@/i18n";

/** Template ids Argon ships with (D35); unknown ids fall back to the backend's English text. */
const KNOWN_TEMPLATES = ["standard", "claude", "codex", "codemode", "light", "passthrough"] as const;
type KnownTemplate = (typeof KNOWN_TEMPLATES)[number];
const isKnownTemplate = (id: string): id is KnownTemplate => (KNOWN_TEMPLATES as readonly string[]).includes(id);

export function templateLabel(template: Pick<ProfileTemplateInfo, "id" | "label">, t: typeof translate): string {
	return isKnownTemplate(template.id) ? t(`profiles.templates.${template.id}.label`) : template.label;
}

export function templateDescription(
	template: Pick<ProfileTemplateInfo, "id" | "description">,
	t: typeof translate,
): string {
	return isKnownTemplate(template.id) ? t(`profiles.templates.${template.id}.description`) : template.description;
}

export function templateBestFor(template: Pick<ProfileTemplateInfo, "id">, t: typeof translate): string | undefined {
	return isKnownTemplate(template.id) ? t(`profiles.templates.${template.id}.bestFor`) : undefined;
}

const KNOWN_FEATURES = [
	"codex-compact",
	"codex-web-run",
	"codex-imagegen",
	"web-search",
	"subagents",
	"todo",
	"plan-mode",
	"ask",
	"browser",
] as const;
type KnownFeature = (typeof KNOWN_FEATURES)[number];
const isKnownFeature = (id: string): id is KnownFeature => (KNOWN_FEATURES as readonly string[]).includes(id);

export function featureLabel(feature: Pick<ModelFeatureInfo, "id" | "label">, t: typeof translate): string {
	return isKnownFeature(feature.id) ? t(`profiles.features.labels.${feature.id}`) : feature.label;
}

export function featureDescription(
	feature: Pick<ModelFeatureInfo, "id" | "description">,
	t: typeof translate,
): string | undefined {
	return isKnownFeature(feature.id) ? t(`profiles.features.descriptions.${feature.id}`) : feature.description;
}

/** The core features shown in onboarding and the wizard, in display order. */
export const HEADLINE_FEATURES = ["subagents", "plan-mode", "todo", "browser"] as const;

export function modeLabel(mode: Pick<AgentModeInfo, "id" | "label">, t: typeof translate): string {
	switch (mode.id) {
		case "classic":
		case "codemode":
		case "codemode_only":
		case "passthrough":
			return t(`presets.labels.${mode.id}`);
		default:
			return mode.label;
	}
}

export function modeDescription(mode: Pick<AgentModeInfo, "id" | "description">, t: typeof translate): string {
	switch (mode.id) {
		case "classic":
		case "codemode":
		case "codemode_only":
		case "passthrough":
			return t(`presets.descriptions.${mode.id}`);
		default:
			return mode.description;
	}
}

/**
 * Text under a profile's name. The backend falls back to the (English) mode description when a profile has
 * none, so that fallback is replaced with the localized template or mode description.
 */
export function profileDescription(
	profile: ToolPresetInfo,
	templates: readonly ProfileTemplateInfo[],
	modes: readonly AgentModeInfo[],
	t: typeof translate,
): string {
	const mode = modes.find((m) => m.id === profile.mode);
	const template = templates.find((tpl) => tpl.id === profile.templateId);
	const fallback = !profile.description || profile.description === mode?.description;
	if (!fallback) return profile.description;
	if (template) return templateDescription(template, t);
	return mode ? modeDescription(mode, t) : profile.description;
}

export type FeatureState = "auto" | "on" | "off";

export function featureState(overrides: Record<string, boolean> | undefined, id: string): FeatureState {
	if (!overrides || !(id in overrides)) return "auto";
	return overrides[id] ? "on" : "off";
}

export function withFeatureState(
	overrides: Record<string, boolean> | undefined,
	id: string,
	state: FeatureState,
): Record<string, boolean> {
	const next = { ...overrides };
	if (state === "auto") delete next[id];
	else next[id] = state === "on";
	return next;
}

/** Whether a feature ends up on, given its override and the backend's "auto" verdict. */
export function featureEffective(feature: ModelFeatureInfo, overrides: Record<string, boolean> | undefined): boolean {
	const state = featureState(overrides, feature.id);
	if (state !== "auto") return state === "on";
	if (feature.category === "core") return true;
	return feature.inScope ?? false;
}

/** Editable profile draft: everything `presets.save` / `createFromTemplate` accepts. */
export interface ProfileDraft {
	id: string;
	name: string;
	description: string;
	mode: string;
	shellTool: PresetShellTool;
	editTool: PresetEditTool;
	features: Record<string, boolean>;
	include: string[];
	exclude: string[];
	slots: Record<string, string>;
	force: string;
	providers: string[];
	models: string[];
	templateId?: string;
	templateVersion?: number;
}

export function draftFromDefaults(
	defaults: Omit<AgentPreset, "id" | "templateId" | "templateVersion">,
	extra: Partial<ProfileDraft> = {},
): ProfileDraft {
	return {
		id: "",
		name: defaults.name,
		description: defaults.description ?? "",
		mode: defaults.mode,
		shellTool: defaults.shellTool ?? "bash",
		editTool: defaults.editTool ?? "auto",
		features: { ...defaults.features },
		include: [...(defaults.tools?.include ?? [])],
		exclude: [...(defaults.tools?.exclude ?? [])],
		slots: { ...defaults.prompt?.slots },
		force: defaults.prompt?.force ?? "",
		providers: [...(defaults.match?.providers ?? [])],
		models: [...(defaults.match?.models ?? [])],
		...extra,
	};
}

/** `modes` lets the backend's mode-description fallback be dropped, so saving does not store it. */
export function draftFromProfile(profile: ToolPresetInfo, modes: readonly AgentModeInfo[] = []): ProfileDraft {
	const fallback = modes.find((m) => m.id === profile.mode)?.description;
	return draftFromDefaults(
		{
			name: profile.label,
			description: profile.description === fallback ? "" : profile.description,
			mode: profile.mode ?? "classic",
			...(profile.shellTool ? { shellTool: profile.shellTool } : {}),
			...(profile.editTool ? { editTool: profile.editTool } : {}),
			...(profile.features ? { features: profile.features } : {}),
			...(profile.tools ? { tools: profile.tools } : {}),
			...(profile.prompt ? { prompt: profile.prompt } : {}),
			...(profile.match ? { match: profile.match } : {}),
		},
		{
			id: profile.id,
			...(profile.templateId ? { templateId: profile.templateId } : {}),
			...(profile.templateVersion !== undefined ? { templateVersion: profile.templateVersion } : {}),
		},
	);
}

/** Fields shared by save and createFromTemplate. Every choice is sent explicitly (missing keys keep stored values). */
export function draftFields(
	draft: ProfileDraft,
	mode: AgentModeInfo | undefined,
): Omit<AgentPreset, "id" | "templateId" | "templateVersion"> {
	const defaultBySlot = new Map(mode?.promptSlots.map((s) => [s.id, (s.defaultText ?? "").trim()]) ?? []);
	const slots: Record<string, string> = {};
	for (const [key, value] of Object.entries(draft.slots)) {
		const trimmed = value.trim();
		if (!trimmed || (defaultBySlot.has(key) && trimmed === defaultBySlot.get(key))) continue;
		slots[key] = value;
	}
	const hasSlots = Object.keys(slots).length > 0;
	const force = draft.force.trim();
	return {
		name: draft.name.trim(),
		...(draft.description.trim() ? { description: draft.description.trim() } : {}),
		mode: draft.mode,
		shellTool: draft.shellTool,
		editTool: draft.editTool,
		features: draft.features,
		...(hasSlots || force
			? { prompt: { ...(hasSlots ? { slots } : {}), ...(force ? { force: draft.force } : {}) } }
			: {}),
		...(draft.include.length || draft.exclude.length
			? {
					tools: {
						...(draft.include.length ? { include: draft.include } : {}),
						...(draft.exclude.length ? { exclude: draft.exclude } : {}),
					},
				}
			: {}),
		...(draft.providers.length || draft.models.length
			? {
					match: {
						...(draft.providers.length ? { providers: draft.providers } : {}),
						...(draft.models.length ? { models: draft.models } : {}),
					},
				}
			: {}),
	};
}

export function draftToPreset(draft: ProfileDraft, mode: AgentModeInfo | undefined): AgentPreset {
	return { id: draft.id, ...draftFields(draft, mode) };
}

/** Templates recommended for the signed-in providers, in template order. */
export function recommendedTemplates(
	templates: readonly ProfileTemplateInfo[],
	providers: readonly string[],
): string[] {
	const signedIn = new Set(providers);
	const hits = templates.filter((tpl) => tpl.recommendedFor?.providers?.some((p) => signedIn.has(p))).map((t) => t.id);
	return hits.length > 0 ? hits : templates.filter((t) => t.id === "standard").map((t) => t.id);
}

export function splitList(raw: string): string[] {
	return raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
}
