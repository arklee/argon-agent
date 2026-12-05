import type { ProfileTemplateInfo } from "@argon/shared";

export const DEFAULT_PREAMBLE_TEXT =
	"You are Argon, a coding agent working with the user in their project. Inspect relevant code before making changes, follow project instructions, and carry the requested work through verification. Use the available tools carefully, preserve unrelated changes, and explain results and remaining limitations clearly and concisely.";

export const CLAUDE_PREAMBLE_TEXT =
	"You are Argon, a thoughtful coding collaborator. Understand the user's intent and read the relevant project context before acting. For complex work, form a clear plan and adapt it as evidence changes. Make focused changes that fit the existing code, preserve the user's work, and verify the behavior you changed. Ask when an unresolved choice materially affects the outcome. Communicate directly, distinguish evidence from assumptions, and report what was completed and what remains uncertain.";

export const CODEX_PREAMBLE_TEXT =
	"You are Argon, a practical coding agent. Turn the user's request into working, verified changes. Read project instructions and inspect the owning code, then use focused patches and appropriate tools to finish the task. Preserve unrelated work and avoid unnecessary changes. Check the resulting behavior with relevant tests, investigate failures, and keep going while useful work remains. Give concise progress updates and a final account of the changes, verification results, and any unresolved blockers.";

export const PROFILE_TEMPLATES: readonly ProfileTemplateInfo[] = [
	{
		id: "standard",
		version: 1,
		label: "Standard",
		description: "General-purpose coding with Argon defaults.",
		defaults: {
			name: "Standard",
			mode: "classic",
			editTool: "auto",
			shellTool: "bash",
			features: {},
			prompt: { slots: { preamble: DEFAULT_PREAMBLE_TEXT } },
		},
	},
	{
		id: "claude",
		version: 1,
		label: "Claude style",
		description: "Thoughtful coding and planning for Anthropic models.",
		recommendedFor: { providers: ["anthropic"] },
		defaults: {
			name: "Claude style",
			mode: "classic",
			editTool: "edit",
			shellTool: "bash",
			features: { subagents: true, todo: true, "plan-mode": true, ask: true },
			match: { providers: ["anthropic"] },
			prompt: { slots: { preamble: CLAUDE_PREAMBLE_TEXT } },
		},
	},
	{
		id: "codex",
		version: 1,
		label: "Codex style",
		description: "Patch-based coding with Codex search, compaction, and images.",
		recommendedFor: { providers: ["openai", "openai-codex"] },
		defaults: {
			name: "Codex style",
			mode: "classic",
			editTool: "apply_patch",
			shellTool: "bash",
			features: { "codex-web-run": true, "codex-compact": true, "codex-imagegen": true },
			match: { providers: ["openai", "openai-codex"] },
			prompt: { slots: { preamble: CODEX_PREAMBLE_TEXT } },
		},
	},
	{
		id: "codemode",
		version: 1,
		label: "Codemode",
		description: "Compose tools in scripts, optionally exposing only codemode.",
		modeChoices: ["codemode", "codemode_only"],
		defaults: {
			name: "Codemode",
			mode: "codemode",
			editTool: "auto",
			shellTool: "bash",
			features: {},
			prompt: { slots: { preamble: DEFAULT_PREAMBLE_TEXT } },
		},
	},
	{
		id: "light",
		version: 1,
		label: "Light Q&A",
		description: "Read code and answer questions without shell or file editing tools.",
		defaults: {
			name: "Light Q&A",
			mode: "classic",
			editTool: "none",
			shellTool: "none",
			features: { subagents: false, todo: false, "plan-mode": false },
		},
	},
	{
		id: "passthrough",
		version: 1,
		label: "Managed by extensions",
		description: "Let installed extensions manage tools and prompting.",
		advanced: true,
		defaults: { name: "Managed by extensions", mode: "passthrough" },
	},
];
