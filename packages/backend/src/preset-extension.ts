import type { AgentModeInfo, ModePromptSlot } from "@argon/shared";
import type { BeforeAgentStartEvent, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { log } from "./log.ts";
import { PI_CLOSING_RULES } from "./presets.ts";
import { BUILTIN_MODES, type ResolvedAgentConfig } from "./tool-presets.ts";

/** Event payload extensions emit on `pi.events` ("argon:mode:register") to register a mode (D29). */
export interface ModeRegistrationPayload {
	id: string;
	label: string;
	description?: string;
	requiredTools?: string[];
	ownsTools?: boolean;
	promptSlots?: ModePromptSlot[];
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
		...(mode.unsandboxed !== undefined ? { unsandboxed: mode.unsandboxed } : {}),
	};
}

function isValidSlot(raw: unknown): raw is ModePromptSlot {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
	const s = raw as Record<string, unknown>;
	if (typeof s.id !== "string" || !s.id.trim() || typeof s.label !== "string" || !s.label.trim()) return false;
	if (s.target === "customPrompt" || s.target === "append" || s.target === "rules") return true;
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

/** Mirror Pi's `<tools>` section when `customPrompt` bypasses `buildSystemPromptSections`'s default branch. */
export function buildToolsSection(opts: BeforeAgentStartEvent["systemPromptOptions"]): string {
	const hidden = new Set(opts.hiddenTools);
	const visibleTools = opts.selectedTools.filter((name) => !hidden.has(name) && Boolean(opts.toolSnippets[name]));
	const tools =
		visibleTools.length > 0 ? visibleTools.map((name) => `- ${name}: ${opts.toolSnippets[name]}`).join("\n") : "(none)";
	return `${tools}\n\nAdditional tools may be available.`;
}

/** Mirror Pi's `<rules>` section when `customPrompt` bypasses `buildSystemPromptSections`'s default branch. */
export function buildRulesSection(
	opts: BeforeAgentStartEvent["systemPromptOptions"],
	closingRules: readonly string[] = PI_CLOSING_RULES,
): string {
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
	for (const rule of closingRules) addRule(rule);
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

			pi.on("before_agent_start", (event) => {
				if (!options.isEnabled()) return;
				const preset = options.getPreset();
				const mode = options.modes.get(preset.mode ?? "classic");
				if (!mode || mode.promptSlots.length === 0) return;
				const opts = event.systemPromptOptions;
				const hadRules = opts.sections.rules !== undefined;
				let setCustomPrompt = false;
				let hasRulesSlot = false;
				let closingRules: readonly string[] = PI_CLOSING_RULES;
				for (const slot of mode.promptSlots) {
					const stored = preset.prompt?.slots?.[slot.id];
					let text = (stored === undefined ? (slot.defaultText ?? "") : stored).trim();
					if (slot.target === "customPrompt" && (stored === undefined || !text)) {
						if (opts.customPrompt) continue;
						text = (slot.defaultText ?? "").trim();
					}
					if (slot.target === "rules") {
						hasRulesSlot = true;
						closingRules = text
							.split("\n")
							.map((line) =>
								line
									.trim()
									.replace(/^[-*•](\s+|$)/, "")
									.trim(),
							)
							.filter(Boolean);
						continue;
					}
					if (!text) continue;
					if (slot.target === "customPrompt") {
						event.systemPromptOptions.customPrompt = text;
						setCustomPrompt = true;
						if (!event.systemPromptOptions.sections.tools) {
							event.systemPromptOptions.sections.tools = buildToolsSection(event.systemPromptOptions);
						}
					} else if (slot.target === "append") {
						event.systemPromptOptions.appendSystemPrompt = event.systemPromptOptions.appendSystemPrompt
							? `${event.systemPromptOptions.appendSystemPrompt}\n\n${text}`
							: text;
					} else if (typeof slot.target === "object" && slot.target.section) {
						event.systemPromptOptions.sections[slot.target.section] = text;
					}
				}
				if (!hadRules && (setCustomPrompt || (hasRulesSlot && !opts.customPrompt))) {
					opts.sections.rules = buildRulesSection(opts, closingRules);
				}
			});
		},
	};
}
