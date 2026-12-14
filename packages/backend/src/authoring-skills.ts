import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BuiltinSkillInfo, ExtensionInfo, SubagentSettings } from "@argon/shared";
import { type ExtensionAPI, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { log } from "./log.ts";
import { effectiveSubagentSettings } from "./subagent/agents.ts";

const SKILLS = {
	"extension-authoring": "argon-extension",
	"subagent-authoring": "argon-subagent",
	"extension-adapting": "argon-adapt-extension",
	"pet-authoring": "argon-pet",
} as const;

const warned = new Set<string>();

/** Pass the global ExtensionConfigStore listing so pi selection and Argon policy both apply. */
export function listBuiltinSkills(
	extensions: readonly Pick<ExtensionInfo, "id" | "enabled">[],
	settings: SubagentSettings,
	moduleUrl = import.meta.url,
): BuiltinSkillInfo[] {
	const enabledExtensions = new Set(
		extensions.filter((extension) => extension.enabled).map((extension) => extension.id),
	);
	const skills: BuiltinSkillInfo[] = [];
	for (const [name, skill] of Object.entries(SKILLS)) {
		const directory = resolveAuthoringSkillPath(skill, moduleUrl);
		if (!directory) continue;
		const path = join(directory, "SKILL.md");
		const { frontmatter } = parseFrontmatter<Record<string, unknown>>(readFileSync(path, "utf8"));
		const extensionId = `builtin:${name}`;
		const disabledReason = !enabledExtensions.has(extensionId)
			? "extension-disabled"
			: name === "subagent-authoring" &&
					(!enabledExtensions.has("builtin:subagent") || effectiveSubagentSettings(settings).customize !== true)
				? "subagent-customize-off"
				: undefined;
		skills.push({
			name: typeof frontmatter.name === "string" ? frontmatter.name : skill,
			description: typeof frontmatter.description === "string" ? frontmatter.description : "",
			path,
			extensionId,
			enabled: disabledReason === undefined,
			...(disabledReason ? { disabledReason } : {}),
		});
	}
	return skills;
}

/** Source: backend/src; bundles: main (or app), possibly in a chunks subdirectory. */
export function resolveAuthoringSkillPath(skill: string, moduleUrl = import.meta.url): string | undefined {
	const base = dirname(fileURLToPath(moduleUrl)).replace(/([/\\])app\.asar([/\\])/, "$1app.asar.unpacked$2");
	for (const root of [join(base, "skills"), join(base, "..", "skills")]) {
		const path = join(root, skill);
		try {
			if (statSync(join(path, "SKILL.md")).isFile()) return path;
		} catch {
			// Missing or unreadable bundled data must not prevent session startup.
		}
	}
	const key = join(base, skill);
	if (!warned.has(key)) {
		warned.add(key);
		log.warn(`Built-in skill ${skill} is missing or unreadable near ${base}; skipping it`);
	}
	return undefined;
}

export function createAuthoringSkillExtensions(getSubagentSettings: () => SubagentSettings) {
	return Object.entries(SKILLS).map(([name, skill]) => ({
		name,
		builtin: true,
		replaceable: true,
		factory(pi: ExtensionAPI) {
			pi.on("resources_discover", () => {
				if (
					name === "subagent-authoring" &&
					(effectiveSubagentSettings(getSubagentSettings()).customize !== true ||
						!pi
							.getAllTools()
							.some(
								(tool) =>
									tool.name === "Agent" &&
									tool.sourceInfo.source === "builtin" &&
									tool.sourceInfo.path === "builtin:subagent",
							))
				)
					return;
				const path = resolveAuthoringSkillPath(skill);
				return path ? { skillPaths: [path] } : undefined;
			});
		},
	}));
}
