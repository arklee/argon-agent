import type { SessionTreeStep, SessionTreeToolCall } from "@argon/shared";

/** A tool call paired with the step that answered it (if that step is in the same node). */
export interface PairedToolCall {
	call: SessionTreeToolCall;
	/** The `llm_call` step that issued the call. */
	llmStep: SessionTreeStep;
	result?: SessionTreeStep;
}

export type TurnTimelineItem =
	| { type: "step"; step: SessionTreeStep }
	| { type: "llm"; step: SessionTreeStep; calls: PairedToolCall[] };

/**
 * Group a node's raw steps into a timeline where each LLM call carries its tool calls and their results.
 * Tool results whose call is not in this node (or old sessions without call ids) stay as standalone steps.
 */
export function buildTurnTimeline(steps: readonly SessionTreeStep[]): TurnTimelineItem[] {
	const resultsByCallId = new Map<string, SessionTreeStep>();
	for (const step of steps) {
		if (step.kind === "tool_result" && step.toolCallId) resultsByCallId.set(step.toolCallId, step);
	}
	const paired = new Set<string>();
	const items: TurnTimelineItem[] = [];
	for (const step of steps) {
		if (step.kind === "llm_call") {
			const calls = (step.toolCalls ?? []).map((call): PairedToolCall => {
				const result = resultsByCallId.get(call.id);
				if (result) paired.add(result.entryId);
				return result ? { call, llmStep: step, result } : { call, llmStep: step };
			});
			items.push({ type: "llm", step, calls });
		} else if (step.kind !== "tool_result" || !paired.has(step.entryId)) {
			items.push({ type: "step", step });
		}
	}
	return items;
}

/** Find a tool call in a node by call id, or by the entry id of its result step. */
export function findToolCall(
	steps: readonly SessionTreeStep[],
	ref: { toolCallId?: string; resultEntryId?: string },
): PairedToolCall | undefined {
	let callId = ref.toolCallId;
	if (!callId && ref.resultEntryId) {
		callId = steps.find((s) => s.entryId === ref.resultEntryId && s.kind === "tool_result")?.toolCallId;
	}
	if (!callId) return undefined;
	for (const step of steps) {
		if (step.kind !== "llm_call") continue;
		const call = step.toolCalls?.find((c) => c.id === callId);
		if (!call) continue;
		const result = steps.find((s) => s.kind === "tool_result" && s.toolCallId === callId);
		return result ? { call, llmStep: step, result } : { call, llmStep: step };
	}
	return undefined;
}

/** One-line summary of tool arguments: the first string-ish value, else compact JSON. */
export function summarizeToolArgs(argsJson: string, max = 120): string {
	let text = argsJson;
	try {
		const parsed = JSON.parse(argsJson) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const values = Object.values(parsed as Record<string, unknown>);
			const first = values.find((v) => typeof v === "string" && v.trim()) as string | undefined;
			text = first ?? JSON.stringify(parsed);
			if (text === "{}") return "";
		} else {
			text = JSON.stringify(parsed);
		}
	} catch {
		// Truncated or invalid JSON: show it raw.
	}
	const clean = text.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}
