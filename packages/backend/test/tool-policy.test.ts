import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CODEX_TOOLS_SUPPORTED } from "../src/codex-support.ts";
import { buildBwrapArgs } from "../src/sandbox-linux.ts";
import { buildSeatbeltProfile } from "../src/sandbox-macos.ts";
import { canonicalPath, SandboxPolicy, sandboxSupport } from "../src/sandbox-policy.ts";
import { evaluateToolCall } from "../src/tool-policy.ts";

const dirs: string[] = [];
function makeEnv() {
	const root = canonicalPath(mkdtempSync(join(tmpdir(), "argon-policy-")));
	dirs.push(root);
	const cwd = join(root, "project");
	const outside = join(root, "outside");
	const argonHome = join(root, "argon-home");
	for (const dir of [cwd, outside, argonHome]) mkdirSync(dir, { recursive: true });
	return { root, cwd, outside, argonHome };
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function check(toolName: string, input: unknown) {
	return { toolCallId: "tc-1", toolName, input, signal: undefined };
}

describe("Codex tool policy", () => {
	function base() {
		return {
			...makeEnv(),
			permissionMode: "full-access" as const,
			sandboxSupported: true,
			isVerifiedBuiltin: (_name: string, path: string) => path === "builtin:codex-tools",
			sessionWritableRoots: new Set<string>(),
			sessionEscalationMode: "full-access" as const,
			sessionAllowedTools: new Set(["bash", "exec_command", "write_stdin", "view_image"]),
			settings: { allows: () => true } as never,
		};
	}

	it.each(["exec_command", "write_stdin", "view_image"])("does not trust extensions named %s", (name) => {
		const input = { cmd: "pwd", session_id: 1, path: "ok.png" };
		expect(evaluateToolCall({ ...base(), check: check(name, input), isVerifiedBuiltin: () => false })).toEqual({
			kind: "ask",
		});
	});

	it("checks image paths even in full-access and Plan Mode", () => {
		const env = base();
		for (const planMode of [undefined, { planPath: "plan.md" }]) {
			const view = (path: string) => evaluateToolCall({ ...env, planMode, check: check("view_image", { path }) });
			expect(view("ok.png").kind).toBe("allow");
			expect(view(join(env.argonHome, "secret.png"))).toEqual({ kind: "ask" });
		}
	});

	it("allows verified Windows ACL exec without network isolation", () => {
		const env = base();
		const settings = { support: sandboxSupport("win32") } as never;
		vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
		try {
			expect(
				evaluateToolCall({
					...env,
					settings,
					permissionMode: "workspace-write",
					check: check("exec_command", { cmd: "pwd" }),
				}).kind,
			).toBe("allow");
			// ACL escalation cannot keep readDeny, and native execution must not replace it.
			expect(
				evaluateToolCall({
					...env,
					settings,
					permissionMode: "workspace-write",
					check: check("exec_command", { cmd: "pwd", sandbox_permissions: "require_escalated" }),
				}).kind,
			).toBe("deny");
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("never falls back to native execution", () => {
		const env = base();
		const bwrapSettings = {
			allows: () => true,
			support: { supported: true, mechanism: "bwrap", enforcement: "partial", networkIsolation: false },
		} as never;
		for (const call of [check("exec_command", { cmd: "pwd" }), check("write_stdin", { session_id: 1 })]) {
			expect(evaluateToolCall({ ...env, sandboxSupported: false, check: call }).kind).toBe("deny");
			expect(evaluateToolCall({ ...env, settings: bwrapSettings, check: call }).kind).toBe("deny");
			if (!CODEX_TOOLS_SUPPORTED) expect(evaluateToolCall({ ...env, check: call }).kind).toBe("deny");
		}
	});

	it.runIf(CODEX_TOOLS_SUPPORTED)("requires a fresh escalation and blocks it in Plan Mode", () => {
		const env = base();
		const run = (args: object, planMode?: { planPath: string }) =>
			evaluateToolCall({ ...env, planMode, check: check("exec_command", { cmd: "git status", ...args }) });
		const elevated = { sandbox_permissions: "require_escalated", justification: "  network  " };
		const plan = { planPath: "plan.md" };
		expect(run(elevated)).toEqual({ kind: "ask", requestedMode: "full-access", justification: "network" });
		expect(run(elevated, plan).kind).toBe("deny");
		expect(run({ sandbox_permissions: "use_default" }, plan).kind).toBe("allow");
		expect(run({ sandbox_permissions: "full-access" }).kind).toBe("deny");
		mkdirSync(join(env.cwd, "sub"));
		writeFileSync(join(env.cwd, "file.txt"), "hi");
		expect(run({ workdir: "sub" }).kind).toBe("allow");
		expect(run({ workdir: "file.txt" }).kind).toBe("deny");
		expect(run({ workdir: env.outside }).kind).toBe("deny");
	});

	it.runIf(CODEX_TOOLS_SUPPORTED)("checks stdin against the owning launch and never grants persistent access", () => {
		const env = base();
		type Mode = "workspace-write" | "read-only" | "full-access";
		const write = (permissionMode: Mode, mode: Mode = permissionMode, escalated = false, tty = true, plan = false) =>
			evaluateToolCall({
				...env,
				permissionMode,
				lookupExecLaunch: (id) => (id === 42 ? { mode, escalated, tty } : undefined),
				planMode: plan ? { planPath: "plan.md" } : undefined,
				check: check("write_stdin", { session_id: 42, chars: "git push\n" }),
			});
		expect(write("workspace-write")).toEqual({ kind: "allow" });
		expect(write("full-access")).toEqual({ kind: "allow" });
		expect(write("read-only")).toEqual({ kind: "allow" });
		expect(write("full-access", "full-access", true)).toEqual({ kind: "ask" });
		expect(write("read-only", "full-access")).toEqual({ kind: "ask" });
		expect(write("full-access", "read-only")).toEqual({ kind: "ask" });
		expect(write("read-only", "read-only", false, true, true).kind).toBe("deny");
		expect(write("full-access", "full-access", false, false)).toEqual({
			kind: "deny",
			reason: "Pipe commands do not support stdin",
		});
		for (const [args, kind] of [
			[{ tty: true }, "allow"],
			[{ login: false }, "deny"],
			[{ shell: "sh" }, "deny"],
		] as const)
			expect(evaluateToolCall({ ...env, check: check("exec_command", { cmd: "pwd", ...args }) }).kind).toBe(kind);
	});

	it.runIf(CODEX_TOOLS_SUPPORTED)("allows polling or termination without launch metadata", () => {
		const env = base();
		const stdin = (args: object) =>
			evaluateToolCall({ ...env, check: check("write_stdin", { session_id: 42, ...args }) }).kind;
		expect(stdin({ chars: "" })).toBe("allow");
		expect(stdin({ terminate: true })).toBe("allow");
		expect(stdin({ chars: "\n" })).toBe("deny");
		expect(stdin({ terminate: true, chars: "x" })).toBe("deny");
	});
});

describe("evaluateToolCall", () => {
	it("applies the Plan overlay before existing permissions and grants", () => {
		const { cwd, argonHome } = makeEnv();
		const planPath = join(argonHome, "plans", "session.md");
		const base = {
			permissionMode: "full-access" as const,
			cwd,
			argonHome,
			sandboxSupported: true,
			planMode: { planPath },
			sessionWritableRoots: new Set([cwd]),
			sessionEscalationMode: "full-access" as const,
			sessionAllowedTools: new Set(["write", "mcp_test"]),
			settings: { allows: () => true } as never,
		};
		for (const tool of ["write", "edit", "codex_imagegen"]) {
			expect(evaluateToolCall({ ...base, check: check(tool, { path: planPath }) }).kind).toBe("allow");
			expect(evaluateToolCall({ ...base, check: check(tool, { path: "other" }) }).kind).toBe("deny");
		}
		for (const op of ["Add", "Update", "Delete"]) {
			const input = `*** Begin Patch\n*** ${op} File: ${planPath}\n${op === "Add" ? "+hello\n" : op === "Update" ? "@@\n-old\n+new\n" : ""}*** End Patch`;
			expect(evaluateToolCall({ ...base, check: check("apply_patch", { input }) }).kind).toBe(
				op === "Delete" ? "deny" : "allow",
			);
		}
		for (const shell of ["bash", "powershell"]) {
			expect(evaluateToolCall({ ...base, check: check(shell, { sandboxPermissions: "full-access" }) }).kind).toBe(
				"deny",
			);
			expect(evaluateToolCall({ ...base, sandboxSupported: false, check: check(shell, {}) })).toEqual({
				kind: "ask",
				unsandboxed: true,
			});
		}
		expect(evaluateToolCall({ ...base, check: check("mcp_test", {}) })).toEqual({ kind: "ask" });
		for (const name of [
			"ask",
			"Agent",
			"get_subagent_result",
			"steer_subagent",
			"stop_subagent",
			"exit_plan_mode",
			"codemode",
		]) {
			expect(evaluateToolCall({ ...base, check: check(name, {}) })).toEqual({ kind: "ask" });
			expect(evaluateToolCall({ ...base, isVerifiedBuiltin: () => true, check: check(name, {}) })).toEqual({
				kind: "allow",
			});
		}
		expect(
			evaluateToolCall({
				...base,
				subagentPolicy: { deny: [] },
				isVerifiedBuiltin: () => true,
				check: check("exit_plan_mode", {}),
			}).kind,
		).toBe("deny");
		const move = `*** Begin Patch\n*** Update File: ${planPath}\n*** Move to: ${planPath}.other\n@@\n-old\n+new\n*** End Patch`;
		expect(evaluateToolCall({ ...base, check: check("apply_patch", { input: move }) }).kind).toBe("deny");
		expect(evaluateToolCall({ ...base, check: check("update_plan", {}) }).kind).toBe("deny");
		expect(new SandboxPolicy(cwd, argonHome).canRead(planPath)).toBe(true);
	});
	it("enforces read-only mode for writes and shell escalation while allowing safe reads", () => {
		const { cwd, argonHome } = makeEnv();
		const base = {
			permissionMode: "read-only" as const,
			cwd,
			argonHome,
			sandboxSupported: true,
			sessionWritableRoots: new Set<string>(),
			sessionAllowedTools: new Set<string>(),
		};

		expect(evaluateToolCall({ ...base, check: check("read", { path: "src/index.ts" }) })).toEqual({ kind: "allow" });
		expect(evaluateToolCall({ ...base, check: check("read", { path: join(argonHome, "agent/auth.json") }) }).kind).toBe(
			"ask",
		);

		const writeDecision = evaluateToolCall({ ...base, check: check("write", { path: "src/a.ts" }) });
		expect(writeDecision).toMatchObject({
			kind: "ask",
			requestedMode: "workspace-write",
			sessionGrant: { kind: "writable_dir", dir: join(cwd, "src") },
		});

		for (const shell of ["bash", "powershell"]) {
			// Sandboxed commands without escalation is allowed (runs under read-only OS sandbox).
			expect(evaluateToolCall({ ...base, check: check(shell, { command: "ls" }) })).toEqual({ kind: "allow" });

			// Escalated shell asks with requestedMode and justification.
			const shellEscalation = evaluateToolCall({
				...base,
				check: check(shell, {
					command: "npm install",
					sandboxPermissions: "workspace-write",
					justification: "Install dependencies",
				}),
			});
			expect(shellEscalation).toMatchObject({
				kind: "ask",
				requestedMode: "workspace-write",
				justification: "Install dependencies",
				unsandboxed: false,
				sessionGrant: { kind: "escalation", mode: "workspace-write" },
			});
		}
	});
	it("auto-allows in-workspace writes and sandboxed bash in workspace-write mode", () => {
		const { cwd, argonHome } = makeEnv();
		const outside = canonicalPath("/etc/argon-outside-test");
		const base = {
			permissionMode: "workspace-write" as const,
			cwd,
			argonHome,
			sandboxSupported: true,
			sessionWritableRoots: new Set<string>(),
			sessionAllowedTools: new Set<string>(),
		};

		expect(evaluateToolCall({ ...base, check: check("write", { path: "src/a.ts" }) })).toEqual({ kind: "allow" });
		expect(
			evaluateToolCall({
				...base,
				check: check("apply_patch", { input: "*** Begin Patch\n*** Add File: a.ts\n*** End Patch" }),
			}),
		).toEqual({ kind: "allow" });

		const outsideWrite = evaluateToolCall({ ...base, check: check("write", { path: join(outside, "x.txt") }) });
		expect(outsideWrite).toMatchObject({
			kind: "ask",
			sessionGrant: { kind: "writable_dir", dir: outside },
		});

		// Requesting workspace-write while already in workspace-write is a no-op.
		expect(
			evaluateToolCall({
				...base,
				check: check("bash", { command: "echo hi", sandboxPermissions: "workspace-write" }),
			}),
		).toEqual({ kind: "allow" });

		const fullEsc = evaluateToolCall({
			...base,
			check: check("bash", { command: "brew install jq", sandboxPermissions: "full-access", justification: "Need jq" }),
		});
		expect(fullEsc).toMatchObject({
			kind: "ask",
			unsandboxed: true,
			requestedMode: "full-access",
			justification: "Need jq",
			suggestedRule: undefined,
			sessionGrant: { kind: "escalation", mode: "full-access" },
		});
	});

	it("respects session grants for writable_dir, escalation, and tools", () => {
		const { cwd, outside, argonHome } = makeEnv();

		expect(
			evaluateToolCall({
				permissionMode: "workspace-write",
				cwd,
				argonHome,
				sandboxSupported: true,
				sessionWritableRoots: new Set([outside]),
				sessionAllowedTools: new Set(),
				check: check("write", { path: join(outside, "file.txt") }),
			}),
		).toEqual({ kind: "allow" });

		expect(
			evaluateToolCall({
				permissionMode: "read-only",
				cwd,
				argonHome,
				sandboxSupported: true,
				sessionWritableRoots: new Set(),
				sessionEscalationMode: "full-access",
				sessionAllowedTools: new Set(),
				check: check("bash", { command: "rm -rf /tmp/x", sandboxPermissions: "workspace-write" }),
			}),
		).toEqual({ kind: "allow" });

		expect(
			evaluateToolCall({
				permissionMode: "workspace-write",
				cwd,
				argonHome,
				sandboxSupported: true,
				sessionWritableRoots: new Set(),
				sessionAllowedTools: new Set(["custom_tool"]),
				check: check("custom_tool", { x: 1 }),
			}),
		).toEqual({ kind: "allow" });
	});

	it("asks for bash when OS sandbox is unavailable, and always enforces subagent boundaries", () => {
		const { cwd, argonHome } = makeEnv();
		expect(
			evaluateToolCall({
				permissionMode: "workspace-write",
				cwd,
				argonHome,
				sandboxSupported: false,
				sessionWritableRoots: new Set(),
				sessionAllowedTools: new Set(),
				check: check("bash", { command: "ls" }),
			}),
		).toMatchObject({
			kind: "ask",
			unsandboxed: true,
			requestedMode: "full-access",
			sessionGrant: { kind: "escalation", mode: "full-access" },
		});

		expect(
			evaluateToolCall({
				permissionMode: "full-access",
				cwd,
				argonHome,
				sandboxSupported: true,
				subagentPolicy: { deny: ["bash"] },
				sessionWritableRoots: new Set(),
				sessionAllowedTools: new Set(),
				check: check("bash", { command: "ls" }),
			}),
		).toMatchObject({ kind: "deny" });
	});
});

describe("sandbox profiles for read-only and full-write-keep-read-deny", () => {
	it("preserves readDeny in Seatbelt and bwrap during full-write escalation", () => {
		const { cwd, argonHome } = makeEnv();
		const policy = new SandboxPolicy(cwd, argonHome, cwd, [join(cwd, "tmp")]);

		const roSbpl = buildSeatbeltProfile(policy, { mode: "read-only" });
		expect(roSbpl).toContain("(deny file-write*)");
		expect(roSbpl).not.toContain(`(allow file-write* (subpath ${JSON.stringify(cwd)}))`);

		const escSbpl = buildSeatbeltProfile(policy, { mode: "full-write-keep-read-deny" });
		expect(escSbpl).toContain("(allow default)");
		expect(escSbpl).not.toContain("(deny file-write*)");
		expect(escSbpl).toContain(`(deny file-read* file-write* (subpath ${JSON.stringify(argonHome)}))`);

		const roBwrap = buildBwrapArgs(policy, { mode: "read-only" });
		expect(roBwrap.slice(0, 3)).toEqual(["--ro-bind", "/", "/"]);
		expect(roBwrap).not.toContain(cwd);

		const escBwrap = buildBwrapArgs(policy, { mode: "full-write-keep-read-deny" });
		expect(escBwrap.slice(0, 3)).toEqual(["--bind", "/", "/"]);
		expect(escBwrap).toContain("--tmpfs");
		expect(escBwrap).toContain(argonHome);
	});

	it("auto-allows verified built-in async subagent tools in read-only and workspace-write modes", () => {
		const { cwd, argonHome } = makeEnv();
		for (const permissionMode of ["read-only", "workspace-write"] as const) {
			for (const toolName of ["Agent", "get_subagent_result", "steer_subagent", "stop_subagent"]) {
				expect(
					evaluateToolCall({
						permissionMode,
						cwd,
						argonHome,
						sandboxSupported: true,
						sessionWritableRoots: new Set(),
						sessionAllowedTools: new Set(),
						check: check(toolName, {}),
						isVerifiedBuiltin: (name, path) => name === toolName && path === "builtin:subagent",
					}),
				).toEqual({ kind: "allow" });
			}
		}
		expect(
			evaluateToolCall({
				permissionMode: "workspace-write",
				cwd,
				argonHome,
				sandboxSupported: true,
				sessionWritableRoots: new Set(),
				sessionAllowedTools: new Set(),
				check: check("Agent", {}),
				isVerifiedBuiltin: () => false,
			}),
		).toMatchObject({ kind: "ask" });
	});

	it("auto-allows verified built-in codemode entry tools and asks when unverified", () => {
		const { cwd, argonHome } = makeEnv();
		const entries: Array<[string, string]> = [
			["codemode", "builtin:codemode"],
			["exec", "builtin:vm-codemode"],
			["wait", "builtin:vm-codemode"],
			["run_code", "builtin:vm-codemode"],
		];
		for (const permissionMode of ["read-only", "workspace-write"] as const) {
			for (const [toolName, builtinPath] of entries) {
				expect(
					evaluateToolCall({
						permissionMode,
						cwd,
						argonHome,
						sandboxSupported: true,
						sessionWritableRoots: new Set(),
						sessionAllowedTools: new Set(),
						check: check(toolName, {}),
						isVerifiedBuiltin: (name, path) => name === toolName && path === builtinPath,
					}),
				).toEqual({ kind: "allow" });

				expect(
					evaluateToolCall({
						permissionMode,
						cwd,
						argonHome,
						sandboxSupported: true,
						sessionWritableRoots: new Set(),
						sessionAllowedTools: new Set(),
						check: check(toolName, {}),
						isVerifiedBuiltin: () => false,
					}),
				).toMatchObject({ kind: "ask" });
			}
		}
	});
});
