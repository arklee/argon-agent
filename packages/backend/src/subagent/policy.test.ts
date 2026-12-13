import { describe, expect, it } from "vitest";
import { subagentBoundaryViolation, subagentPermissionMode } from "./policy.ts";

describe("subagent policy", () => {
	it.each([
		["subagent", { task: "hi" }],
		["subagent_custom", {}],
		["bash", { command: "git commit -m x" }],
		["bash", { command: "git -C /other checkout main" }],
		["bash", { command: "git --git-dir=/other/.git push" }],
		["bash", { command: "cat /home/user/.argon/auth.json" }],
		["bash", { command: "echo x > /home/user/.argon/settings.json" }],
		["read", { path: "/home/user/.argon/auth.json" }],
		["write", { path: "/home/user/.argon/settings.json" }],
		["edit", { path: "/home/user/.argon/models.json" }],
		["apply_patch", { input: "*** Begin Patch\n*** Add File: /home/user/.argon/mcp.json\n+{}\n*** End Patch" }],
	])("allows %s without explicit deny rules", (tool, input) => {
		expect(subagentBoundaryViolation({ deny: [] }, tool, input)).toBeUndefined();
	});

	it("enforces explicit tool and target deny rules", () => {
		expect(subagentBoundaryViolation({ deny: ["subagent"] }, "subagent", {})).toContain("deny");
		expect(subagentBoundaryViolation({ deny: ["bash: git *"] }, "bash", { command: "git push" })).toContain("deny");
		expect(
			subagentBoundaryViolation({ deny: ["write: */settings.json"] }, "write", { path: "/x/settings.json" }),
		).toContain("deny");
		expect(subagentBoundaryViolation({ deny: ["bash: git *"] }, "bash", { command: "ls" })).toBeUndefined();
	});

	it("enforces allowedTools on nested and direct calls while allowing codemode", () => {
		const policy = { deny: [], allowedTools: ["read", "grep", "find", "ls"] };
		expect(subagentBoundaryViolation(policy, "read", { path: "a.ts" })).toBeUndefined();
		expect(subagentBoundaryViolation(policy, "codemode", { code: "return 1" })).toBeUndefined();
		for (const wrapper of ["exec", "wait", "run_code"])
			expect(subagentBoundaryViolation(policy, wrapper, { code: "return 1" })).toBeUndefined();
		expect(subagentBoundaryViolation(policy, "write", { path: "a.ts" })).toContain("not in allowed tools");
		expect(subagentBoundaryViolation(policy, "mcp__github__create_issue", {})).toContain("not in allowed tools");
	});

	it("inherits bash denials but never bash or read grants for exec_command", () => {
		const exec = (deny: string[], allowedTools?: string[]) =>
			subagentBoundaryViolation({ deny, allowedTools }, "exec_command", { cmd: " git push", command: "ls" });
		for (const rule of ["bash", "bash: git *", "exec_command: git *"]) expect(exec([rule])).toContain("deny");
		for (const name of ["read", "bash"]) expect(exec([], [name])).toContain("not in allowed tools");
		expect(exec(["bash: ls"], ["exec_command"])).toBeUndefined();
	});

	it("retains the parent permission mode cap", () => {
		expect(subagentPermissionMode("read-only", "full-access")).toBe("read-only");
		expect(subagentPermissionMode("workspace-write", "full-access")).toBe("workspace-write");
		expect(subagentPermissionMode("full-access", "workspace-write")).toBe("workspace-write");
		expect(subagentPermissionMode("full-access")).toBe("full-access");
	});
});

it("groups editing allowlist entries while retaining per-name deny rules", () => {
	for (const allowed of ["edit", "write", "apply_patch"])
		for (const tool of ["edit", "write", "apply_patch"]) {
			expect(subagentBoundaryViolation({ allowedTools: [allowed], deny: [] }, tool, {})).toBeUndefined();
		}
	expect(subagentBoundaryViolation({ allowedTools: ["edit"], deny: ["apply_patch"] }, "apply_patch", {})).toContain(
		"deny",
	);
	expect(subagentBoundaryViolation({ allowedTools: ["edit"], deny: ["apply_patch"] }, "write", {})).toBeUndefined();
});
