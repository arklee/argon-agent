import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { RequestError } from "../request-error.ts";
import { isAgentDisabled, type SubagentDefinition } from "./agents.ts";
import { findEarlierRun } from "./runner.ts";

/** Earlier runs take precedence over agent names, and stay scoped to the parent's branch. */
export function resolveMentionTarget(
	branch: readonly SessionEntry[],
	agents: readonly SubagentDefinition[],
	target: string,
	disabled?: readonly string[],
): { agent: SubagentDefinition; resume?: string; name?: string } {
	const earlier = findEarlierRun(branch, target);
	const key = (earlier?.agent ?? target).trim().toLowerCase();
	const agent =
		earlier?.agentDefinition ??
		agents.find((a) => a.name.toLowerCase() === key) ??
		(earlier
			? {
					name: earlier.agent,
					description: "Resumed subagent",
					systemPrompt: "",
					source: "user" as const,
					tools: ["read", "grep", "find", "ls"],
				}
			: undefined);
	if (agent && (earlier || (agent.enabled !== false && !isAgentDisabled(agent.name, disabled)))) {
		return { agent, ...(earlier ? { resume: earlier.sessionId, name: earlier.runName } : {}) };
	}
	throw new RequestError(
		"bad_request",
		`Unknown subagent target "${target}". Available agents: ${agents
			.filter((a) => a.enabled !== false && !isAgentDisabled(a.name, disabled))
			.map((a) => a.name)
			.join(", ")}`,
	);
}
