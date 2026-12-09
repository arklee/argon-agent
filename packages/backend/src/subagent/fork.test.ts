import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { BUILTIN_AGENTS } from "./agents.ts";
import { completedForkBranch, forkPrompt, resolveInheritContext } from "./fork.ts";
import { subagentBoundaryViolation } from "./policy.ts";

const agent = BUILTIN_AGENTS[0]!;
describe("fork decisions", () => {
	it.each([
		["always", false, false, true],
		["always", undefined, false, true],
		["never", true, true, false],
		["model", true, false, true],
		["model", false, true, false],
		["model", undefined, true, true],
		["model", undefined, undefined, false],
	] as const)("%s call=%s definition=%s -> %s", (setting, call, definition, expected) => {
		expect(resolveInheritContext({ inheritContext: setting }, call, { ...agent, inheritContext: definition })).toBe(
			expected,
		);
	});
	it("excludes the entire in-progress user turn and preserves completed custom and compaction entries", () => {
		const entries = [
			{ type: "message", id: "u1", message: { role: "user" } },
			{ type: "message", id: "a1", message: { role: "assistant", content: [] } },
			{ type: "custom_message", id: "c" },
			{ type: "compaction", id: "compact" },
			{ type: "message", id: "u2", message: { role: "user", timestamp: 20 } },
			{ type: "message", id: "steer", message: { role: "user", timestamp: 21 } },
			{ type: "message", id: "a2", message: { role: "assistant", content: [{ type: "toolCall", id: "call" }] } },
			{ type: "custom", id: "later" },
		] as unknown as SessionEntry[];
		expect(completedForkBranch(entries, "call", true, 20).map((e) => e.id)).toEqual(["u1", "a1", "c", "compact"]);
		expect(completedForkBranch(entries, undefined, false)).toEqual(entries);
	});
	it("composes rules and task and blocks nested subagent tools before the allowlist", () => {
		const policy = { deny: ["bash: rm *"], allowedTools: ["read", "Agent"], blockSubagents: true };
		const text = forkPrompt(agent, policy, "Inspect");
		expect(text).not.toContain(agent.systemPrompt);
		expect(text).toContain("Inspect");
		expect(text).toContain("Do not launch subagents");
		expect(subagentBoundaryViolation(policy, "Agent", {})).toContain("nesting");
		expect(subagentBoundaryViolation(policy, "bash", { command: "rm file" })).toBeTruthy();
		expect(subagentBoundaryViolation(policy, "read", { path: "x" })).toBeUndefined();
	});
});
