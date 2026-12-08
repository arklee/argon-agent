import type { TurnEndEvent } from "@earendil-works/pi-coding-agent";

type Assistant = Extract<TurnEndEvent["message"], { role: "assistant" }>;
type Call = Extract<Assistant["content"][number], { type: "toolCall" }>;
type Results = TurnEndEvent["toolResults"];
const pathKey = /(?:^|[_-])(?:paths?|files?|filepaths?|filenames?|dirs?|directories?|cwd|urls?|uris?)(?:[_-]|$)/i;
const progressKey =
	/(?:^|[_-])(?:skip|offset|limit|page(?:num|index|size)?|cursor|since|before|after|start|from|first|take)(?:[_-]|$)/i;
const pathToken = /[/\\]|\.[A-Za-z0-9_-]{1,8}$/;

function canonical(value: unknown, normalized = false, key?: string): unknown {
	if (Array.isArray(value)) return value.map((item) => canonical(item, normalized, key));
	const snakeKey = key?.replace(/([a-z0-9])([A-Z])/g, "$1_$2");
	const verbatim = snakeKey !== undefined && (pathKey.test(snakeKey) || progressKey.test(snakeKey));
	if (normalized && typeof value === "string") {
		return [
			"string",
			verbatim
				? value
				: value
						.split(/(\s+)/)
						.map((part) => (pathToken.test(part) ? part : part.replace(/\d+/g, "<n>")))
						.join(""),
		];
	}
	if (normalized && typeof value === "number") return verbatim ? value : ["number"];
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([k, v]) => [k, canonical(v, normalized, k)]),
	);
}
function summary(text: string, limit: number): string {
	const clean = text.replace(/\s+/g, " ").trim();
	return clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}
export interface LoopDetection {
	kind: "repeated_tool_call" | "unresolved_tool_call";
	toolName: string;
	count: number;
	argumentsSummary: string;
	resultSummary: string;
}
export class ToolCallLoopGuard {
	private lastHash: string | undefined;
	private lastNormalized: string | undefined;
	private lastText: string | undefined;
	private count = 0;
	private unresolved = 0;
	private readonly threshold: number;
	private readonly exempt: Set<string>;
	constructor(options: { threshold?: number; exemptTools?: readonly string[] } = {}) {
		this.threshold = Math.max(1, Math.trunc(options.threshold ?? 5));
		this.exempt = new Set(options.exemptTools ?? []);
	}
	reset() {
		this.lastHash = this.lastNormalized = this.lastText = undefined;
		this.count = this.unresolved = 0;
	}
	recordTurn(message: Assistant, results: Results): LoopDetection | null {
		const calls = message.content.filter((part): part is Call => part.type === "toolCall");
		if (!calls.length) {
			this.reset();
			return null;
		}
		const unresolved = calls.every((call) =>
			results.some(
				(result) =>
					result.toolCallId === call.id &&
					result.isError &&
					result.content.some((part) => part.type === "text" && part.text === `Tool ${call.name} not found`),
			),
		);
		if (unresolved) this.unresolved++;
		else if (calls.every((call) => this.exempt.has(call.name))) {
			this.reset();
			return null;
		} else this.unresolved = 0;
		const hash = (normalized: boolean) =>
			JSON.stringify(calls.map((call) => JSON.stringify([call.name, canonical(call.arguments, normalized)])).sort());
		const exact = hash(false);
		const normalized = hash(true);
		const text = message.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join(" ")
			.replace(/\s+/g, " ")
			.trim();
		this.count =
			exact === this.lastHash || (text.length > 0 && text === this.lastText && normalized === this.lastNormalized)
				? this.count + 1
				: 1;
		this.lastHash = exact;
		this.lastNormalized = text ? normalized : undefined;
		this.lastText = text || undefined;
		const kind =
			this.unresolved >= this.threshold
				? "unresolved_tool_call"
				: this.count >= this.threshold
					? "repeated_tool_call"
					: undefined;
		if (!kind) return null;
		const call =
			(kind === "unresolved_tool_call" ? calls.at(-1) : calls.find((c) => !this.exempt.has(c.name))) ?? calls[0];
		if (!call) return null;
		const result = results.find((item) => item.toolCallId === call.id);
		return {
			kind,
			toolName: call.name,
			count: kind === "unresolved_tool_call" ? this.unresolved : this.count,
			argumentsSummary: summary(JSON.stringify(canonical(call.arguments)), 400),
			resultSummary: summary(
				result?.content
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join("\n") ?? "",
				200,
			),
		};
	}
}

export function loopRedirect(detection: LoopDetection): string {
	const { kind, toolName, count, argumentsSummary, resultSummary } = detection;
	const intro =
		kind === "unresolved_tool_call"
			? `Your last ${count} turns called only tools that do not exist. Latest: \`${toolName}\` with\n\`${argumentsSummary}\``
			: `The \`${toolName}\` call pattern repeated for ${count} consecutive turns:\n\`${argumentsSummary}\``;
	const advice =
		kind === "unresolved_tool_call"
			? "NEVER call a tool name that is not in your tool definitions. Call one of your defined tools by its exact name, or summarize findings and yield if complete."
			: `NEVER repeat the \`${toolName}\` call pattern this turn. Change the operation or choose a different tool. Summarize findings and yield if complete.`;
	return `<system-interrupt reason="tool_call_loop_detected">\n${intro}\n\nLast result (truncated): \`${resultSummary}\`\n\n${advice}\n</system-interrupt>`;
}
