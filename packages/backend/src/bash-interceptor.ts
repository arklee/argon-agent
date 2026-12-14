import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { shellCommand } from "./permissions.ts";

export interface BashInterceptionResult {
	block: boolean;
	message?: string;
	suggestedTool?: string;
}

const ENV_ASSIGNMENT_RE = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+)+/;

/**
 * Split a shell command into flat segments on unquoted `&&`, `||`, `;`, `\n`, and `|`,
 * skipping segments that receive piped stdin (immediately preceded by a single `|`).
 * Leading environment assignments are stripped from each kept segment.
 */
function extractSegments(command: string): { command: string; pipesStdout: boolean; pipedStdin: boolean }[] {
	const segments: { command: string; pipesStdout: boolean; pipedStdin: boolean }[] = [];
	const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;
	let pipedStdin = false;

	const flush = (pipesStdout = false) => {
		const trimmed = current.trim();
		if (trimmed) {
			const stripped = trimmed.replace(ENV_ASSIGNMENT_RE, "").trim();
			if (stripped) segments.push({ command: stripped, pipesStdout, pipedStdin });
		}
		current = "";
	};

	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") quote = null;
			current += ch;
			continue;
		}
		if (ch === "\\") {
			current += ch;
			escaped = true;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = null;
			current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
			const match = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|([^\s;|&<>]+))/.exec(command.slice(i));
			if (match) {
				heredocs.push({ delimiter: match[2] ?? match[3] ?? match[4]!, stripTabs: !!match[1] });
				current += match[0];
				i += match[0].length - 1;
				continue;
			}
		}
		if (ch === ";" || ch === "\n") {
			flush();
			pipedStdin = false;
			if (ch === "\n") {
				for (const doc of heredocs.splice(0)) {
					while (i + 1 < command.length) {
						const end = command.indexOf("\n", i + 1);
						const line = command.slice(i + 1, end < 0 ? command.length : end).replace(/\r$/, "");
						i = end < 0 ? command.length : end;
						if ((doc.stripTabs ? line.replace(/^\t+/, "") : line) === doc.delimiter) break;
					}
				}
			}
			continue;
		}
		if (ch === "&" && command[i + 1] === "&") {
			flush();
			pipedStdin = false;
			i++;
			continue;
		}
		if (ch === "|") {
			if (command[i + 1] === "|") {
				flush();
				pipedStdin = false;
				i++;
			} else {
				flush(true);
				pipedStdin = true;
			}
			continue;
		}
		current += ch;
	}
	flush();
	return segments;
}

export function extractNonPipedSegments(command: string): string[] {
	return extractSegments(command)
		.filter((segment) => !segment.pipedStdin)
		.map((segment) => segment.command);
}

function hasEscapeComment(command: string): boolean {
	let quote: "'" | '"' | null = null;
	let escaped = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (escaped) {
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			escaped = true;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "#" && (i === 0 || /[\s;|&]/.test(command[i - 1]!))) {
			const end = command.indexOf("\n", i);
			if (/^#\s*argon:allow-bash(?:\s|$)/.test(command.slice(i, end < 0 ? undefined : end))) return true;
			i = end < 0 ? command.length : end;
		}
	}
	return false;
}

interface Rule {
	target: string;
	fallbackTarget?: string;
	match: (segment: string) => boolean;
	reason: (tool: string) => string;
}

const RULES: readonly Rule[] = [
	{
		target: "read",
		match: (seg) => {
			if (!/^(?:cat|head|tail|less|more)(?:\s|$)/.test(seg)) return false;
			// Allow write redirections (handled by the write rule) and live log tailing.
			if (/(?:>>?|<<)/.test(seg)) return false;
			if (/^tail\s+(?:.*\s)?(?:-f|--follow)(?:\s|$)/.test(seg)) return false;
			return true;
		},
		reason: (tool) =>
			`Blocked: use the \`${tool}\` tool instead of \`cat\`/\`head\`/\`tail\`/\`less\`/\`more\` to read files.`,
	},
	{
		target: "grep",
		match: (seg) => /^(?:grep|rg|ripgrep|ag|ack)(?:\s|$)/.test(seg),
		reason: (tool) =>
			`Blocked: use the \`${tool}\` tool instead of \`grep\`/\`rg\`/\`ag\`/\`ack\` to search file contents.`,
	},
	{
		target: "find",
		match: (seg) => {
			if (/^fd(?:\s|$)/.test(seg))
				return !/(?:^|\s)(?:-x|-X|--exec(?:-batch)?|--changed-within|--changed-before|-S|--size|-o|--owner)(?:[=\s]|$)/.test(
					seg,
				);
			if (!/^find(?:\s|$)/.test(seg)) return false;
			if (
				/(?:^|\s)-(?:delete|exec(?:dir)?|ok(?:dir)?|print0|printf|fprint\w*|ls|fls|newer\w*|[amc]time|[amc]min|size|perm|user|group|empty|links|inum|samefile)(?:\s|$)/.test(
					seg,
				)
			)
				return false;
			return /(?:^|\s)-(?:name|iname|type|maxdepth|mindepth|path|regex)(?:\s|$)/.test(seg);
		},
		reason: (tool) => `Blocked: use the \`${tool}\` tool instead of \`find\`/\`fd\` to locate files.`,
	},
	{
		target: "edit",
		fallbackTarget: "apply_patch",
		match: (seg) =>
			/^sed\s+(?:.*\s)?(?:-i(?:\S*)?|--in-place(?:=\S*)?)(?:\s|$)/.test(seg) ||
			/^perl\s+(?:.*\s)?-[^\s]*i[^\s]*(?:\s|$)/.test(seg) ||
			/^awk\s+(?:.*\s)?-i\s+inplace(?:\s|$)/.test(seg),
		reason: (tool) => `Blocked: use the \`${tool}\` tool instead of in-place \`sed\`/\`perl\`/\`awk\` to edit files.`,
	},
	{
		target: "write",
		match: (seg) => {
			if (!/^(?:echo|printf|cat)(?:\s|$)/.test(seg)) return false;
			if (seg.startsWith("cat") && !/<</.test(seg) && !/(?:^|\s)>>?\s*\S/.test(seg)) return false;
			const redirect = /(?:^|\s)>>?\s*([^\s;|&]+)/.exec(seg);
			if (!redirect) return false;
			const dest = redirect[1]?.replace(/^["']|["']$/g, "");
			return Boolean(dest && dest !== "/dev/null");
		},
		reason: (tool) =>
			`Blocked: use the \`${tool}\` tool instead of shell redirection (\`echo\`/\`printf\`/\`cat >\`) to write files.`,
	},
];

export function checkBashInterception(command: string, availableTools: readonly string[]): BashInterceptionResult {
	const segments = extractSegments(command);
	if (hasEscapeComment(segments.map((segment) => segment.command).join("\n"))) return { block: false };
	const tools = new Set(availableTools);
	for (const { command: seg, pipesStdout, pipedStdin } of segments) {
		for (const rule of RULES) {
			if ((pipesStdout || pipedStdin) && ["read", "grep", "find"].includes(rule.target)) continue;
			const effectiveTool = tools.has(rule.target)
				? rule.target
				: rule.fallbackTarget && tools.has(rule.fallbackTarget)
					? rule.fallbackTarget
					: undefined;
			if (!effectiveTool) continue;
			if (rule.match(seg)) {
				return {
					block: true,
					suggestedTool: effectiveTool,
					message:
						`${rule.reason(effectiveTool)} If the dedicated tool cannot do this (or the user explicitly asked for this exact command), append ` +
						"`# argon:allow-bash`.",
				};
			}
		}
	}
	return { block: false };
}

export function createBashInterceptorExtension(): ExtensionFactory {
	return (pi) => {
		pi.on("tool_call", (event) => {
			if (event.toolName !== "bash" && event.toolName !== "powershell" && event.toolName !== "exec_command") return;
			if (
				event.toolName === "exec_command" &&
				!pi
					.getAllTools()
					.some(
						(tool) =>
							tool.name === "exec_command" &&
							tool.sourceInfo?.source === "builtin" &&
							tool.sourceInfo.path === "builtin:codex-tools",
					)
			)
				return;
			const command = shellCommand(event.toolName, event.input) ?? "";
			if (!command) return;
			const result = checkBashInterception(command, pi.getActiveTools());
			if (result.block) {
				return { block: true, reason: result.message };
			}
		});
	};
}
