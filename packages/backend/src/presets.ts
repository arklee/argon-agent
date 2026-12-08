import type { AgentConfig, PresetInfo } from "@argon/shared";

export const DEFAULT_PREAMBLE_TEXT =
	"You are Argon, a coding agent working with the user in their project. Inspect relevant code before making changes, follow project instructions, and carry the requested work through verification. Use the available tools carefully, preserve unrelated changes, and explain results and remaining limitations clearly and concisely.";

export const CODEX_PREAMBLE_TEXT =
	"You are Argon, a practical coding agent. Turn the user's request into working, verified changes. Read project instructions and inspect the owning code, then use focused patches and appropriate tools to finish the task. Preserve unrelated work and avoid unnecessary changes. Check the resulting behavior with relevant tests, investigate failures, and keep going while useful work remains. Give concise progress updates and a final account of the changes, verification results, and any unresolved blockers.";

export const BUILTIN_PRESETS: readonly PresetInfo[] = [
	{
		id: "standard",
		version: 2,
		label: "Standard",
		description:
			"Codemode scripts alongside the built-in tools, with subagents, web search, task list, browser, and ask.",
		defaults: {
			mode: "codemode",
			editTool: "edit",
			shellTool: "bash",
			features: {
				subagents: true,
				"web-search": true,
				todo: true,
				"plan-mode": true,
				browser: true,
				ask: true,
			},
			prompt: { slots: { preamble: DEFAULT_PREAMBLE_TEXT } },
		},
	},
	{
		id: "traditional",
		version: 1,
		label: "Traditional",
		description: "Traditional tools without codemode, with subagents, web search, task list, browser, and ask.",
		defaults: {
			mode: "classic",
			editTool: "edit",
			shellTool: "bash",
			features: {
				subagents: true,
				"web-search": true,
				todo: true,
				"plan-mode": true,
				browser: true,
				ask: true,
			},
			prompt: { slots: { preamble: DEFAULT_PREAMBLE_TEXT } },
		},
	},
	{
		id: "codex",
		version: 2,
		label: "Codex style",
		description: "OpenAI features with apply_patch and codemode-only mode by default.",
		modeChoices: ["codemode", "codemode_only"],
		defaults: {
			mode: "codemode_only",
			editTool: "apply_patch",
			shellTool: "bash",
			features: {
				"codex-web-run": true,
				"codex-compact": true,
				"codex-imagegen": true,
				subagents: true,
				todo: true,
				"plan-mode": true,
				browser: true,
				ask: true,
			},
			prompt: { slots: { preamble: CODEX_PREAMBLE_TEXT } },
		},
	},
	{
		id: "minimal",
		version: 1,
		label: "Minimal",
		description: "Pi's built-in tools without Argon presets or extensions; let your own extensions manage everything.",
		defaults: {
			mode: "passthrough",
			features: {
				subagents: false,
				"web-search": false,
				todo: false,
				"plan-mode": false,
				ask: false,
				browser: false,
				"codex-web-run": false,
				"codex-compact": false,
				"codex-imagegen": false,
			},
		},
	},
];

export function defaultAgentConfig(): AgentConfig {
	const standard = BUILTIN_PRESETS[0]!;
	return {
		...structuredClone(standard.defaults),
		presetId: standard.id,
		presetVersion: standard.version,
	};
}
