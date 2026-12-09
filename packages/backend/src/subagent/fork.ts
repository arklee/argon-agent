import type { SubagentSettings } from "@argon/shared";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { SubagentDefinition } from "./agents.ts";
import type { SubagentPolicy } from "./policy.ts";
import { buildSubagentCore, describeBoundaries, REPORT_GUIDE } from "./prompt.ts";

export function resolveInheritContext(
	settings: SubagentSettings,
	call: boolean | undefined,
	agent: SubagentDefinition,
): boolean {
	if (settings.inheritContext === "always") return true;
	if (settings.inheritContext === "never") return false;
	return call ?? agent.inheritContext ?? false;
}

/** Retain completed turns only, excluding the user turn containing the invoking tool call. */
export function completedForkBranch(
	branch: readonly SessionEntry[],
	toolCallId?: string,
	parentRunning = true,
	runStartTimestamp?: number,
): SessionEntry[] {
	let cutoff = branch.length;
	if (toolCallId) {
		const index = branch.findIndex(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "assistant" &&
				entry.message.content.some((block) => block.type === "toolCall" && block.id === toolCallId),
		);
		if (index >= 0) cutoff = index;
		else if (!parentRunning) return [...branch];
	}
	if (parentRunning) {
		const firstUser =
			runStartTimestamp === undefined
				? -1
				: branch.findIndex(
						(entry, index) =>
							index < cutoff &&
							entry.type === "message" &&
							entry.message.role === "user" &&
							entry.message.timestamp === runStartTimestamp,
					);
		if (firstUser >= 0) return branch.slice(0, firstUser);
		for (let index = cutoff - 1; index >= 0; index--) {
			const entry = branch[index];
			if (entry?.type === "message" && entry.message.role === "user") {
				cutoff = index;
				break;
			}
		}
	}
	return branch.slice(0, cutoff);
}

export function forkPrompt(agent: SubagentDefinition, policy: SubagentPolicy, task: string): string {
	const readOnly = Boolean(
		agent.tools?.length && !agent.tools.some((t) => ["write", "edit", "apply_patch"].includes(t.toLowerCase())),
	);
	const role = agent.name.toLowerCase() === "general-purpose" && agent.source === "builtin" ? "" : agent.systemPrompt;
	return [
		role,
		buildSubagentCore(readOnly),
		describeBoundaries(policy),
		"Permissions are fixed. Do not rephrase a denied action. Other people may be editing the repository. Do not launch subagents.",
		REPORT_GUIDE,
		task,
	]
		.filter(Boolean)
		.join("\n\n");
}
