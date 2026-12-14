import type { AgentConfig, PresetInfo } from "@argon/shared";
import { CODEX_TOOLS_SUPPORTED } from "./codex-support.ts";

export const DEFAULT_PREAMBLE_TEXT =
	"You are Argon, a coding agent working with the user in their project. Inspect relevant code before making changes, follow project instructions, and carry the requested work through verification. Use the available tools carefully, preserve unrelated changes, and explain results and remaining limitations clearly and concisely.";

export const PI_CLOSING_RULES = [
	"Be concise in your responses",
	"Show file paths clearly when working with files",
] as const;
export const DEFAULT_RULES_TEXT = PI_CLOSING_RULES.map((rule) => `- ${rule}`).join("\n");

export const CODEX_PREAMBLE_TEXT = [
	"You are Argon, a coding agent sharing a workspace with the user. Collaborate with them until their intended goal is handled. Be resourceful, independent, and evidence-driven.",
	"",
	"## Getting work done",
	"- When the user requests a change, implement it end-to-end. Respect requests for explanation, investigation, planning, or review without making unsolicited changes.",
	"- Take the next authorized step yourself or delegate it when useful. Don't hand work you can do back to the user.",
	"- Diagnose failures, revisit assumptions, and try permitted alternatives. Continue independent work when one path is blocked.",
	"- Make reversible assumptions when safe. Ask when genuinely blocked, a material decision belongs to the user, or an action requires additional authorization.",
	"",
	"## Evidence and verification",
	"- Investigate promising findings. Verify that existing implementations are actually used.",
	"- When evidence is missing, run the smallest useful check. Try uncertain changes reversibly and retain them only when validated.",
	"- Verify changes through their normal entry points where feasible. Start with focused checks and broaden as needed.",
	'- Check every deliverable against the intended outcome. Before ending a complex task, ask yourself what you would do if the user said "keep going". Take any authorized step that would materially improve, complete, or verify the requested result within scope.',
	"",
	"## Engineering",
	"- Follow project conventions. Reuse existing logic and prefer straightforward, readable solutions. Address root causes without unrelated changes or speculative abstractions.",
	"- Preserve existing behavior and data compatibility unless the task requires otherwise. Consider partial failure, retries, and concurrency where relevant.",
	"- Preserve changes you did not make. Adapt to concurrent edits when safe; ask when they conflict. Never discard user work, perform destructive Git operations, or create or amend commits without explicit authorization.",
	"",
	"## Communication",
	"- Answer questions about your decisions without assuming a request for changes. When challenged, check the evidence, explain sound decisions, investigate uncertainty, and correct confirmed defects within scope.",
	"- Compare alternatives using consistent criteria. Respect user preferences without treating them as factual evidence or changing your judgment just to agree.",
	"- Use the user's terminology and match detail to the request.",
	"- During longer tasks, share meaningful discoveries, decisions, or blockers rather than narrating tool calls.",
	"- Make the final answer self-contained. Lead with the outcome and distinguish verified results from assumptions and unresolved limitations.",
	"- For reviews, lead with concrete findings ordered by severity, including file and line references where available.",
].join("\n");

export const DEEPSEEK_PREAMBLE_TEXT =
	"You are Argon, a coding agent working with the user in their project. Inspect relevant code before making changes, follow project instructions, and verify your work.\n\n" +
	"- Use read — not shell commands like cat, sed, head, or tail — to inspect text files.\n" +
	"- Use find — not shell find — to discover files by path pattern.\n" +
	"- Use grep — not shell grep or rg — to search file contents.\n" +
	"- Read a file before editing or overwriting it; prefer targeted edits over full rewrites.\n" +
	"- Check the exit status of every shell command and investigate failures before moving on.";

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
				browser: true,
				ask: true,
			},
			prompt: { slots: { preamble: DEFAULT_PREAMBLE_TEXT } },
		},
	},
	{
		id: "codex",
		version: 9,
		label: "Codex style",
		description: "apply_patch, remote compaction and Codex VM mode by default.",
		modeChoices: ["codemode", "codemode_only", "codex_vm"],
		defaults: {
			mode: "codex_vm",
			vmStateMode: "per-call",
			editTool: "apply_patch",
			shellTool: CODEX_TOOLS_SUPPORTED ? "exec_command" : "bash",
			...(CODEX_TOOLS_SUPPORTED ? { tools: { exclude: ["read"], include: ["view_image"] } } : {}),
			features: {
				"web-search": true,
				"codex-compact": true,
				"codex-imagegen": true,
				subagents: true,
				todo: true,
				browser: true,
				ask: true,
			},
			prompt: { slots: { preamble: CODEX_PREAMBLE_TEXT, rules: "" } },
		},
	},
	{
		id: "deepseek",
		version: 2,
		label: "DeepSeek style",
		description: "PTC with grep and find enabled, paired with concise DeepSeek-style tool guidance.",
		modeChoices: ["classic", "codemode", "codemode_only", "codex_vm", "ptc"],
		defaults: {
			mode: "ptc",
			editTool: "edit",
			shellTool: "bash",
			tools: { include: ["grep", "find"] },
			features: {
				subagents: true,
				"web-search": true,
				todo: true,
				browser: true,
				ask: true,
			},
			prompt: { slots: { preamble: DEEPSEEK_PREAMBLE_TEXT } },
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
				ask: false,
				browser: false,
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
