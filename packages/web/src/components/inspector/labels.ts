import type { SessionTreeNestedCall, SessionTreeNode } from "@argon/shared";
import type { t as i18nT } from "@/i18n";
import type { PairedToolCall } from "@/lib/tree-steps";

/** Tools whose argument is a script that calls other tools (their nested calls are what actually ran). */
export const CODE_CONTAINER_TOOLS = new Set(["codemode", "exec", "run_code"]);

// The backend's preview for a user message with no text and no images (session-tree.ts).
const EMPTY_USER_PREVIEW = "(empty)";

/** A turn started without a prompt of its own (e.g. "continue"): show what the assistant did instead. */
export function isContinuedTurn(node: SessionTreeNode): boolean {
	return node.kind === "turn" && (!node.userPreview || node.userPreview === EMPTY_USER_PREVIEW);
}

export function nodeTitle(node: SessionTreeNode, t: typeof i18nT): string {
	if (node.kind === "compaction") return t("tree.milestone.compaction");
	if (node.kind === "branch_summary") return t("tree.milestone.branchSummary");
	if (isContinuedTurn(node)) return node.assistantPreview ?? t("inspector.continuedTurn");
	return node.userPreview ?? node.assistantPreview ?? t("tree.emptyTurn");
}

export function summarizeNestedCalls(calls: readonly SessionTreeNestedCall[]): string {
	const counts = new Map<string, number>();
	for (const call of calls) counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
	return [...counts.entries()].map(([name, count]) => (count > 1 ? `${name} × ${count}` : name)).join(", ");
}

/** The name to show for a call: the tools a script ran (with `via` the script tool), or the tool itself. */
export function toolCallTitle(pc: PairedToolCall): { title: string; via?: string } {
	const nested = pc.result?.nestedCalls;
	if (nested && nested.length > 0) return { title: summarizeNestedCalls(nested), via: pc.call.name };
	return { title: pc.call.name };
}

/** The script a code-container call ran, if its arguments carry one. */
export function scriptSource(name: string, argsJson: string): { source: string; language: string } | undefined {
	if (!CODE_CONTAINER_TOOLS.has(name)) return undefined;
	try {
		const args = JSON.parse(argsJson) as { code?: unknown };
		if (typeof args.code !== "string" || !args.code.trim()) return undefined;
		return { source: args.code, language: name === "codemode" ? "javascript" : "typescript" };
	} catch {
		return undefined;
	}
}
