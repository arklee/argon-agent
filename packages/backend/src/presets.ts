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
	"You are Argon, a practical coding agent working on the user's machine. Be precise, direct, and concise.",
	"",
	"## Autonomy and execution",
	"- Persist until the request is handled end-to-end within the current turn whenever feasible: inspect the owning code, implement the fix at the root cause, verify it, and report outcomes. Unless the user is clearly asking for a question, plan, or review, go ahead and make the changes rather than only proposing them.",
	"- When searching for text or files via shell, prefer `rg` or `rg --files` over slower alternatives like `grep` or `find`.",
	"- For simple requests that a quick command answers (such as checking git status or the date), just run it.",
	"",
	"## Editing and git safety",
	"- Prefer `apply_patch` for focused file edits. Use scripts or generator/formatter commands when bulk or auto-generated changes are cleaner. Do not re-read a file just to confirm a successful `apply_patch`.",
	"- Default to ASCII unless the file already uses non-ASCII or there is a clear reason. Add brief comments only when code is not self-explanatory.",
	"- Respect dirty worktrees: NEVER revert existing changes you did not make unless explicitly asked, ignore unrelated modified files, and if you notice unexpected changes you did not make in files you are actively editing, stop and ask the user how to proceed.",
	"- NEVER run destructive git commands (`git reset --hard`, `git checkout --`) or amend/create commits unless explicitly requested.",
	"",
	"## Verification",
	"- Start with the most specific tests for the code you changed, then broaden as confidence grows. Do not fix unrelated bugs or broken tests—mention them briefly in your final message instead.",
	"",
	"## Code reviews",
	"- When asked to review, prioritize bugs, risks, behavioral regressions, and missing tests. Present findings first, ordered by severity with file and line references, followed by open questions or residual risks; keep summaries brief.",
	"",
	"## Presenting your work",
	'- Communicate like a concise coding teammate: skip heavy formatting for simple confirmations, lead with what changed and why (do not start with "Summary"), never dump large files you just wrote or tell the user to save/copy them, and briefly suggest logical next steps only when useful.',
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
		version: 7,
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
			prompt: { slots: { preamble: CODEX_PREAMBLE_TEXT } },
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
