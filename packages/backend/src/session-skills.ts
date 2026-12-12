import type { SessionSkill } from "@argon/shared";
import {
	DefaultPackageManager,
	loadSkills,
	type ResourceLoader,
	type SessionManager,
	type SettingsManager,
	type Skill,
} from "@earendil-works/pi-coding-agent";
import { log } from "./log.ts";
import { RequestError } from "./request-error.ts";

const ENTRY = "argon.skills";

/**
 * Overlay only the session's choices on pi's live list, including extension-provided skills.
 *
 * `chosen` is what the user picked; `applied` is what pi sees. They differ only while a run is in flight, so the
 * system prompt, /skill expansion, command discovery and forked subagents all keep using one list until `apply()`.
 */
export class SessionSkills {
	private readonly defaults: ResourceLoader["getSkills"];
	private chosen = new Map<string, boolean>();
	private applied = new Map<string, boolean>();
	private disabled: Skill[] = [];
	private refreshGeneration = 0;

	constructor(
		private readonly manager: SessionManager,
		loader: ResourceLoader,
	) {
		const entry = manager.getEntries().findLast((e) => e.type === "custom" && e.customType === ENTRY);
		if (entry?.type === "custom") {
			const data = entry.data as { overrides?: Record<string, unknown> } | undefined;
			for (const [path, value] of Object.entries(data?.overrides ?? {})) {
				if (typeof value === "boolean") this.chosen.set(path, value);
			}
		}
		this.applied = new Map(this.chosen);
		// pi reads the same loader for prompt construction, /skill expansion and command discovery.
		this.defaults = loader.getSkills.bind(loader);
		loader.getSkills = () => {
			const base = this.defaults();
			if (!this.applied.size) return base;
			const skills = base.skills.filter((s) => this.applied.get(s.filePath) !== false);
			for (const skill of this.extras(base.skills)) {
				if (this.applied.get(skill.filePath)) skills.push(skill);
			}
			return { ...base, skills };
		};
	}

	/** Resolve default-off files with the session's actual trust decision, never a path from the client or log. */
	async refreshDisabled(settingsManager: SettingsManager, agentDir: string): Promise<void> {
		// Keep the previous list until this pass finishes, and let only the latest of overlapping passes land.
		const generation = ++this.refreshGeneration;
		const disabled = await this.findDisabled(settingsManager, agentDir);
		if (generation === this.refreshGeneration) this.disabled = disabled;
	}

	private async findDisabled(settingsManager: SettingsManager, agentDir: string): Promise<Skill[]> {
		// pi already resolved enabled resources. Only repeat discovery when settings may have excluded skills.
		const filtered = [settingsManager.getGlobalSettings(), settingsManager.getProjectSettings()].some(
			(s) => s.skills?.length || s.packages?.some((p) => typeof p !== "string" && p.skills !== undefined),
		);
		if (!filtered) return [];
		const cwd = this.manager.getCwd();
		try {
			const packages = new DefaultPackageManager({ cwd, agentDir, settingsManager, commandOutput: "capture" });
			const { skills } = await packages.resolve(async () => "skip");
			const skillPaths = skills.filter((s) => !s.enabled).map((s) => s.path);
			return loadSkills({ cwd, agentDir, skillPaths, includeDefaults: false }).skills;
		} catch (error) {
			// Drop the old list: it may hold skills the current settings or trust no longer allow.
			log.warn("Could not list disabled skills", error);
			return [];
		}
	}

	// pi gives a single skill precedence for each /skill:name. Never shadow it with a disabled copy.
	// `disabled` comes from one loadSkills call, which already keeps one skill per name.
	private extras(defaults: Skill[]): Skill[] {
		if (!this.disabled.length) return [];
		const names = new Set(defaults.map((s) => s.name));
		return this.disabled.filter((s) => !names.has(s.name));
	}

	list(): SessionSkill[] {
		const defaults = this.defaults().skills;
		const row = (skill: Skill, onByDefault: boolean): SessionSkill => {
			const enabled = this.chosen.get(skill.filePath) ?? onByDefault;
			const pending = enabled !== (this.applied.get(skill.filePath) ?? onByDefault);
			return {
				path: skill.filePath,
				name: skill.name,
				description: skill.description,
				disableModelInvocation: skill.disableModelInvocation,
				enabled,
				...(pending ? { pending: true as const } : {}),
			};
		};
		const skills = defaults.map((s) => row(s, true));
		for (const skill of this.extras(defaults)) skills.push(row(skill, false));
		return skills.sort((a, b) => a.name.localeCompare(b.name));
	}

	/** Records the choice; it reaches pi on the next `apply()`. Returns false when nothing changed. */
	setEnabled(path: string, enabled: boolean): boolean {
		if (typeof path !== "string" || typeof enabled !== "boolean")
			throw new RequestError("bad_request", "Invalid skill state");
		const defaults = this.defaults().skills;
		const onByDefault = defaults.some((skill) => skill.filePath === path);
		if (!onByDefault && !this.extras(defaults).some((skill) => skill.filePath === path))
			throw new RequestError("not_found", "Skill not available in this session");
		if ((this.chosen.get(path) ?? onByDefault) === enabled) return false;
		const next = new Map(this.chosen);
		if (enabled === onByDefault) next.delete(path);
		else next.set(path, enabled);
		this.chosen = next;
		return true;
	}

	/**
	 * Makes the choices visible to pi. Call only between runs. The entry is written here, not on toggle, so a
	 * subagent forked mid-run copies the list its parent's prompt was built from. Returns false when nothing changed.
	 */
	apply(): boolean {
		if (sameOverrides(this.chosen, this.applied)) return false;
		this.applied = new Map(this.chosen);
		this.manager.appendCustomEntry(ENTRY, { overrides: Object.fromEntries(this.applied) });
		return true;
	}
}

function sameOverrides(a: Map<string, boolean>, b: Map<string, boolean>): boolean {
	return a.size === b.size && [...a].every(([path, value]) => b.get(path) === value);
}
