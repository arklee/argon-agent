import type { AgentModeInfo, ModePromptSlot } from "@argon/shared";
import type { BeforeAgentStartEvent, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { log } from "./log.ts";
import { BUILTIN_MODES, type ResolvedAgentConfig } from "./tool-presets.ts";

/** Event payload extensions emit on `pi.events` ("argon:mode:register") to register a mode (D29). */
export interface ModeRegistrationPayload {
	id: string;
	label: string;
	description?: string;
	requiredTools?: string[];
	ownsTools?: boolean;
	promptSlots?: ModePromptSlot[];
	allowForcePrompt?: boolean;
	unsandboxed?: boolean;
	activate?: (ctx: ExtensionContext) => void | Promise<void>;
	deactivate?: (ctx: ExtensionContext) => void | Promise<void>;
}

export interface RegisteredMode extends AgentModeInfo {
	activate?: (ctx: ExtensionContext) => void | Promise<void>;
	deactivate?: (ctx: ExtensionContext) => void | Promise<void>;
}

function toModeInfo(mode: RegisteredMode): AgentModeInfo {
	return {
		id: mode.id,
		label: mode.label,
		description: mode.description,
		...(mode.builtin !== undefined ? { builtin: mode.builtin } : {}),
		...(mode.requiredTools?.length ? { requiredTools: mode.requiredTools } : {}),
		...(mode.ownsTools !== undefined ? { ownsTools: mode.ownsTools } : {}),
		promptSlots: mode.promptSlots,
		...(mode.allowForcePrompt !== undefined ? { allowForcePrompt: mode.allowForcePrompt } : {}),
		...(mode.unsandboxed !== undefined ? { unsandboxed: mode.unsandboxed } : {}),
	};
}

function isValidSlot(raw: unknown): raw is ModePromptSlot {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const s = raw as Record<string, unknown>;
	if (typeof s.id !== "string" || !s.id.trim() || typeof s.label !== "string" || !s.label.trim()) return false;
	if (s.target === "customPrompt" || s.target === "append") return true;
	if (
		s.target &&
		typeof s.target === "object" &&
		!Array.isArray(s.target) &&
		typeof (s.target as { section?: unknown }).section === "string" &&
		(s.target as { section: string }).section.trim()
	) {
		return true;
	}
	return false;
}

/** Per-session registry of built-in and extension-registered modes (decisions D29). */
export class ModeRegistry {
	private readonly modes = new Map<string, RegisteredMode>();

	constructor() {
		for (const mode of BUILTIN_MODES) {
			this.modes.set(mode.id, { ...mode });
		}
	}

	register(payload: unknown): void {
		if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
		const p = payload as Partial<ModeRegistrationPayload>;
		const id = typeof p.id === "string" ? p.id.trim() : "";
		const label = typeof p.label === "string" ? p.label.trim() : "";
		if (!id || !label) return;
		const existing = this.modes.get(id);
		if (existing?.builtin) {
			log.warn(`Ignoring argon:mode:register attempt to overwrite built-in mode "${id}"`);
			return;
		}
		const requiredTools = Array.isArray(p.requiredTools)
			? p.requiredTools.filter((t): t is string => typeof t === "string" && Boolean(t.trim()))
			: undefined;
		const promptSlots = Array.isArray(p.promptSlots) ? p.promptSlots.filter(isValidSlot) : [];
		this.modes.set(id, {
			id,
			label,
			description: typeof p.description === "string" ? p.description : "",
			builtin: false,
			...(requiredTools?.length ? { requiredTools } : {}),
			...(typeof p.ownsTools === "boolean" ? { ownsTools: p.ownsTools } : {}),
			promptSlots,
			...(typeof p.allowForcePrompt === "boolean" ? { allowForcePrompt: p.allowForcePrompt } : {}),
			...(typeof p.unsandboxed === "boolean" ? { unsandboxed: p.unsandboxed } : {}),
			...(typeof p.activate === "function" ? { activate: p.activate } : {}),
			...(typeof p.deactivate === "function" ? { deactivate: p.deactivate } : {}),
		});
	}

	get(id: string | undefined): RegisteredMode | undefined {
		return id ? this.modes.get(id) : undefined;
	}

	list(): AgentModeInfo[] {
		return [...this.modes.values()].map(toModeInfo);
	}
}

/** Interpolate template variables for advanced `forceSystemPrompt` overrides (decisions D29). */
export function renderForcePromptTemplate(
	template: string,
	event: BeforeAgentStartEvent,
	ctx: ExtensionContext,
): string {
	const opts = event.systemPromptOptions;
	const hidden = new Set(opts.hiddenTools ?? []);
	const visibleTools = opts.selectedTools.filter((name) => !hidden.has(name));
	const toolsText = visibleTools
		.map((name) => {
			const snippet = opts.toolSnippets[name];
			return snippet ? `- ${name}: ${snippet}` : `- ${name}`;
		})
		.join("\n");
	const skillsText = opts.skills.map((s) => `- ${s.name}${s.description ? `: ${s.description}` : ""}`).join("\n");
	const contextFilesText = opts.contextFiles.map((f) => `## ${f.path}\n\n${f.content}`).join("\n\n");
	const modelText = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
	const dateText = new Date().toISOString().slice(0, 10);

	const vars: Record<string, string> = {
		cwd: opts.cwd,
		date: dateText,
		model: modelText,
		tools: toolsText,
		skills: skillsText,
		contextFiles: contextFilesText,
	};
	return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => (key in vars ? vars[key]! : match));
}

/** Mirror Pi's `<tools>` section when `customPrompt` bypasses `buildSystemPromptSections`'s default branch. */
export function buildToolsSection(opts: BeforeAgentStartEvent["systemPromptOptions"]): string {
	const hidden = new Set(opts.hiddenTools);
	const visibleTools = opts.selectedTools.filter((name) => !hidden.has(name) && Boolean(opts.toolSnippets[name]));
	const tools =
		visibleTools.length > 0 ? visibleTools.map((name) => `- ${name}: ${opts.toolSnippets[name]}`).join("\n") : "(none)";
	return `${tools}\n\nAdditional tools may be available.`;
}

/** Mirror Pi's `<rules>` section when `customPrompt` bypasses `buildSystemPromptSections`'s default branch. */
export function buildRulesSection(opts: BeforeAgentStartEvent["systemPromptOptions"]): string {
	const hidden = new Set(opts.hiddenTools);
	const declaredTools = opts.selectedTools.filter((name) => !hidden.has(name));
	const rules: string[] = [];
	const seen = new Set<string>();
	const addRule = (rule: string) => {
		const normalized = rule.trim();
		if (!normalized || seen.has(normalized)) return;
		seen.add(normalized);
		rules.push(normalized);
	};

	const hasBash = declaredTools.includes("bash");
	const hasPowerShell = declaredTools.includes("powershell");
	const hasGrep = declaredTools.includes("grep");
	const hasFind = declaredTools.includes("find");
	const hasLs = declaredTools.includes("ls");
	if ((hasBash || hasPowerShell) && !hasGrep && !hasFind && !hasLs) {
		if (hasBash && hasPowerShell) {
			addRule("Use bash or PowerShell for file operations like listing, searching, and finding files");
		} else if (hasPowerShell) {
			addRule("Use PowerShell for file operations like listing, searching, and finding files");
		} else {
			addRule("Use bash for file operations like ls, rg, find");
		}
	}

	for (const name of declaredTools) {
		for (const rule of opts.toolGuidelines[name] ?? []) addRule(rule);
	}
	for (const rule of opts.promptGuidelines) addRule(rule);
	addRule("Be concise in your responses");
	addRule("Show file paths clearly when working with files");
	return rules.map((rule) => `- ${rule}`).join("\n");
}

export function createPresetExtension(options: {
	isEnabled: () => boolean;
	getPreset: () => ResolvedAgentConfig;
	modes: ModeRegistry;
}): InlineExtension {
	return {
		name: "argon-preset",
		builtin: true,
		replaceable: true,
		factory(pi) {
			pi.events.on("argon:mode:register", (payload) => {
				options.modes.register(payload);
			});

			pi.on("before_agent_start", (event, ctx) => {
				if (!options.isEnabled()) return;
				const preset = options.getPreset();
				const mode = options.modes.get(preset.mode ?? "classic");
				const force = preset.prompt?.force?.trim();
				if (force && mode?.allowForcePrompt !== false) {
					return { systemPrompt: renderForcePromptTemplate(force, event, ctx) };
				}
				const slots = preset.prompt?.slots;
				if (!mode || mode.promptSlots.length === 0 || !slots) return;
				for (const slot of mode.promptSlots) {
					const raw = slots[slot.id];
					const text = typeof raw === "string" ? raw.trim() : "";
					if (!text) continue;
					if (slot.target === "customPrompt") {
						event.systemPromptOptions.customPrompt = text;
						if (!event.systemPromptOptions.sections.tools) {
							event.systemPromptOptions.sections.tools = buildToolsSection(event.systemPromptOptions);
						}
						if (!event.systemPromptOptions.sections.rules) {
							event.systemPromptOptions.sections.rules = buildRulesSection(event.systemPromptOptions);
						}
					} else if (slot.target === "append") {
						event.systemPromptOptions.appendSystemPrompt = event.systemPromptOptions.appendSystemPrompt
							? `${event.systemPromptOptions.appendSystemPrompt}\n\n${text}`
							: text;
					} else if (typeof slot.target === "object" && slot.target.section) {
						event.systemPromptOptions.sections[slot.target.section] = text;
					}
				}
			});
		},
	};
}
