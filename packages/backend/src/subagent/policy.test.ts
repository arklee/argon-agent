import { describe, expect, it } from "vitest";
import {
	forbiddenGitCommand,
	matchesDenyPattern,
	subagentBoundaryViolation,
	subagentPermissionMode,
} from "./policy.ts";

const POLICY = {
	argonHome: "/home/user/.argon",
	agentDir: "/home/user/.argon/agent",
	deny: ["bash: curl *", "write"],
};

describe("subagentPermissionMode", () => {
	it("never escalates beyond parent ask mode", () => {
		expect(subagentPermissionMode("ask", "auto")).toBe("ask");
		expect(subagentPermissionMode("ask", undefined)).toBe("ask");
		expect(subagentPermissionMode("auto", "ask")).toBe("ask");
		expect(subagentPermissionMode("auto", undefined)).toBe("auto");
	});
});

describe("forbiddenGitCommand", () => {
	it("allows read-only git subcommands", () => {
		expect(forbiddenGitCommand("git status")).toBeUndefined();
		expect(forbiddenGitCommand("git diff --stat && git log -n 5")).toBeUndefined();
	});

	it("blocks mutating git subcommands and global path overrides", () => {
		expect(forbiddenGitCommand("git commit -m 'x'")).toBeDefined();
		expect(forbiddenGitCommand("git status && git push")).toBeDefined();
		expect(forbiddenGitCommand("git -C /other status")).toBeDefined();
		expect(forbiddenGitCommand("git --git-dir=/x/.git log")).toBeDefined();
	});
});

describe("subagentBoundaryViolation", () => {
	it("blocks nested subagents, deny rules, mutating git, and Argon state writes", () => {
		expect(subagentBoundaryViolation(POLICY, "subagent", { task: "hi" }, "/repo")).toContain("nested");
		expect(subagentBoundaryViolation(POLICY, "bash", { command: "curl https://x" }, "/repo")).toContain("deny");
		expect(subagentBoundaryViolation(POLICY, "write", { path: "a.ts" }, "/repo")).toContain("deny");
		expect(subagentBoundaryViolation(POLICY, "bash", { command: "git checkout main" }, "/repo")).toContain("git");
		expect(
			subagentBoundaryViolation({ ...POLICY, deny: [] }, "edit", { path: "/home/user/.argon/settings.json" }, "/repo"),
		).toContain("read-only");
		expect(subagentBoundaryViolation({ ...POLICY, deny: [] }, "bash", { command: "cat auth.json" }, "/repo")).toContain(
			"read-only",
		);
	});

	it("matches deny patterns accurately", () => {
		expect(matchesDenyPattern("bash: npm test*", "bash", "npm test --watch")).toBe(true);
		expect(matchesDenyPattern("bash: npm test*", "bash", "npm run lint")).toBe(false);
		expect(matchesDenyPattern("write", "write", null)).toBe(true);
	});
});
