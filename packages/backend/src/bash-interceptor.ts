import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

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
export function extractNonPipedSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	let escaped = false;
	let pipedStdin = false;

	const flush = () => {
		const trimmed = current.trim();
		if (trimmed && !pipedStdin) {
			const stripped = trimmed.replace(ENV_ASSIGNMENT_RE, "").trim();
			if (stripped) segments.push(stripped);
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
		if (ch === ";" || ch === "\n") {
			flush();
			pipedStdin = false;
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
				flush();
				pipedStdin = true;
			}
			continue;
		}
		current += ch;
	}
	flush();
	return segments;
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
		match: (seg) =>
			/^fd(?:\s|$)/.test(seg) ||
			/^find\s+.*(?:^|\s)-(?:name|iname|type|maxdepth|mindepth|path|regex)(?:\s|$)/.test(seg),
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
	const tools = new Set(availableTools);
	const segments = extractNonPipedSegments(command);
	for (const seg of segments) {
		for (const rule of RULES) {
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
					message: rule.reason(effectiveTool),
				};
			}
		}
	}
	return { block: false };
}

export function createBashInterceptorExtension(): ExtensionFactory {
	return (pi) => {
		pi.on("tool_call", (event) => {
			if (event.toolName !== "bash") return;
			const input = event.input as { command?: unknown } | undefined;
			const command = typeof input?.command === "string" ? input.command : "";
			if (!command) return;
			const result = checkBashInterception(command, pi.getActiveTools());
			if (result.block) {
				return { block: true, reason: result.message };
			}
		});
	};
}
