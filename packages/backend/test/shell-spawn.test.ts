import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import * as support from "../src/codex-support.ts";
import { createCodexToolsExtension } from "../src/codex-tools.ts";
import { ExecSessionManager } from "../src/exec-session-manager.ts";
import { activeToolNames } from "../src/model-family.ts";
import { ArgonSandbox, createSandboxExtension, type SandboxSession } from "../src/sandbox.ts";
import * as driver from "../src/sandbox-driver.ts";
import { SandboxProxy } from "../src/sandbox-proxy.ts";
import { WindowsAclHost } from "../src/sandbox-windows.ts";
import { ArgonSettingsStore } from "../src/settings.ts";
import { powerShellCommand, resolveModelShell, shellSpawnSpec } from "../src/shell-spawn.ts";

const config = { shell: "bash.exe", args: ["-c", "runner"], commandTransport: "env" as const };
const command = "echo 'hello world'";
const env = { PI_BASH_COMMAND: command };
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});
it("honors shell transport", () => {
	expect(shellSpawnSpec({ shell: "bash", args: ["-c"] }, command)).toEqual({ argv: ["bash", "-c", command], env: {} });
	expect(shellSpawnSpec(config, command)).toEqual({ argv: ["bash.exe", "-c", "runner"], env });
	expect(() => shellSpawnSpec({ ...config, commandTransport: "stdin" }, command)).toThrow(/WSL/);
});
it.each(["bash", "powershell"] as const)(
	"transports the command through sandbox wrappers and full-access exec_command (%s)",
	async (kind) => {
		const psConfig = { shell: "pwsh.exe", args: ["-Command"] };
		const cwd = process.cwd();
		const session = { cwd, id: "test" } as SandboxSession;
		const settings = new ArgonSettingsStore("/argon", undefined, {
			supported: true,
			mechanism: "seatbelt",
			enforcement: "full",
			networkIsolation: true,
		});
		vi.spyOn(SandboxProxy.prototype, "start").mockResolvedValue(1234);
		vi.spyOn(support, "supportsCodexTools").mockReturnValue(true);
		const spawn = vi.spyOn(driver, "spawnSandboxedArgv").mockResolvedValue({ exitCode: 0, outputTail: "" });
		await new ArgonSandbox(settings)
			.operations({ session, toolCallId: "test" }, config)
			.exec(command, cwd, { onData() {} });
		const manager = new ExecSessionManager(() => {});
		const registerTool = vi.fn();
		await createCodexToolsExtension(
			{
				cwd,
				settings,
				session: () => session,
				mode: () => "full-access",
				modelShell: { kind, config: () => (kind === "powershell" ? psConfig : config) },
			},
			() => manager,
			false,
		).factory({ registerTool } as never);
		const execTool = registerTool.mock.calls.find(([tool]) => tool.name === "exec_command")?.[0];
		expect(execTool.promptGuidelines.join(" ").includes("$LASTEXITCODE")).toBe(kind === "powershell");
		await execTool.execute("id", { cmd: command });
		expect(spawn).toHaveBeenCalledTimes(2);
		if (kind === "powershell") {
			expect(spawn.mock.calls[1]?.[0]).toEqual(["pwsh.exe", "-Command", powerShellCommand(psConfig, command)]);
			return;
		}
		for (const [argv, , options] of spawn.mock.calls) {
			expect(argv.slice(-3)).toEqual(["bash.exe", "-c", "runner"]);
			expect(argv).not.toContain(command);
			expect(options?.env).toMatchObject(env);
		}
	},
);
it.each([undefined, "old"])("restores inherited ACL environment after spawn throws (%s)", async (old) => {
	vi.stubEnv("PI_BASH_COMMAND", old);
	const host = new WindowsAclHost();
	const spawn = () => {
		expect(process.env).toMatchObject({ ...env, TMP: "temp", TEMP: "temp" });
		throw new Error("spawn failed");
	};
	Object.assign(host, { ensureSessionSandbox: async () => ({ tempDir: "temp", sandbox: { spawn } }) });
	await expect(host.exec(["bash.exe"], ".", "id", "workspace-write", { extraEnv: env, onData() {} })).rejects.toThrow(
		"spawn failed",
	);
	expect(process.env.PI_BASH_COMMAND).toBe(old);
});

const ps = { shell: "C:\\Windows\\PowerShell.exe", args: ["-Command"] };
it("selects bash or PowerShell by platform, preference, explicit path and transport", () => {
	const bash = vi.fn(() => config);
	const options = { platform: "win32" as const, bash, powershell: () => ps };
	expect(resolveModelShell({ ...options, windowsShell: "powershell", shellPath: "ignored" }).config()).toBe(ps);
	expect(bash).not.toHaveBeenCalled();
	expect(resolveModelShell({ ...options, platform: "darwin", windowsShell: "powershell" }).config()).toBe(config);
	expect(resolveModelShell(options).config()).toBe(config);
	expect(resolveModelShell({ ...options, bash: () => ({ ...config, commandTransport: "stdin" }) }).config()).toBe(ps);
	bash.mockImplementation(() => {
		throw new Error("missing");
	});
	expect(resolveModelShell(options).config()).toBe(ps);
	const explicit = resolveModelShell({ ...options, shellPath: "explicit" });
	expect(explicit.kind).toBe("bash");
	expect(() => explicit.config()).toThrow("missing");
	expect(bash).toHaveBeenLastCalledWith("explicit");
});
it("matches pi's PowerShell wrapping including legacy exit handling", () => {
	const source = readFileSync(
		new URL("./core/tools/powershell.js", import.meta.resolve("@earendil-works/pi-coding-agent")),
		"utf8",
	);
	const prefix = powerShellCommand({ ...ps, shell: "pwsh.exe" }, "");
	const suffix = powerShellCommand(ps, "").slice(prefix.length);
	expect(source).toContain(`const UTF8_OUTPUT_PREFIX = ${JSON.stringify(prefix)}`);
	expect(source).toContain(`const WINDOWS_POWERSHELL_EXIT_SUFFIX = '${suffix.replaceAll("\n", "\\n")}'`);
	expect(powerShellCommand(ps, "echo `")).toBe(`${prefix}echo \``);
});
it("switches the shell slot and runs the PowerShell override through sandbox operations", async () => {
	const registered = ["bash", "powershell"];
	expect(activeToolNames(["bash"], { registered, codemode: false, shellTool: "powershell" })).toEqual(["powershell"]);
	const cwd = process.cwd();
	const settings = new ArgonSettingsStore("/argon", undefined, {
		supported: true,
		mechanism: "seatbelt",
		enforcement: "full",
		networkIsolation: true,
	});
	const registerTool = vi.fn();
	const exec = vi.fn().mockResolvedValue({ exitCode: 0 });
	const operations = vi.spyOn(ArgonSandbox.prototype, "operations").mockReturnValue({ exec });
	const ext = createSandboxExtension({
		cwd,
		settings,
		mode: () => "read-only",
		session: () => ({ cwd, id: "test" }) as SandboxSession,
		modelShell: { kind: "powershell", config: () => ps },
	});
	if (typeof ext === "function") throw new Error("Expected inline extension");
	await ext.factory({ registerTool, on: vi.fn() } as never);
	const tool = registerTool.mock.calls.find(([tool]) => tool.name === "powershell")?.[0];
	expect(tool.parameters.properties).toHaveProperty("justification");
	await tool.execute("test", { command, sandboxPermissions: "workspace-write" });
	expect(operations).toHaveBeenCalledWith(expect.anything(), ps, "workspace-write");
	expect(exec.mock.calls[0]?.[0]).toBe(powerShellCommand(ps, command));
});

it.each(["bash", "powershell"] as const)("defers missing Windows %s errors to execution", (windowsShell) => {
	const lookup = vi.fn(() => {
		throw new Error("missing executable");
	});
	const shell = resolveModelShell({ platform: "win32", windowsShell, bash: lookup, powershell: lookup });
	expect(shell.kind).toBe(windowsShell);
	expect(lookup).not.toHaveBeenCalled();
	expect(() => shell.config()).toThrow("missing executable");
});

it("keeps a missing custom bash path until execution, including pi's full-access tool", async () => {
	const cwd = process.cwd();
	const shellPath = `${cwd}/missing-shell-${process.pid}`;
	const shell = resolveModelShell({ platform: "darwin", shellPath });
	expect(shell.kind).toBe("bash");
	const message = `Custom shell path not found: ${shellPath}`;
	expect(() => shell.config()).toThrow(message);
	const registerTool = vi.fn();
	const ext = createSandboxExtension({
		cwd,
		settings: new ArgonSettingsStore("/argon"),
		mode: () => "full-access",
		session: () => ({ cwd }) as SandboxSession,
		modelShell: shell,
	});
	if (typeof ext === "function") throw new Error("Expected inline extension");
	await ext.factory({ registerTool, on: vi.fn() } as never);
	const tool = registerTool.mock.calls.find(([tool]) => tool.name === "bash")?.[0];
	await expect(tool.execute("test", { command: "echo test" })).rejects.toThrow(message);
});

it("runs exec_command in the Windows ACL host and refuses escalation", async () => {
	const cwd = process.cwd();
	const settings = new ArgonSettingsStore("/argon", undefined, {
		supported: true,
		mechanism: "windows-acl",
		enforcement: "partial",
		networkIsolation: false,
	});
	vi.spyOn(support, "supportsCodexTools").mockReturnValue(true);
	const acl = vi.spyOn(WindowsAclHost.prototype, "exec").mockResolvedValue({ exitCode: 0, outputTail: "" });
	const native = vi.spyOn(driver, "spawnSandboxedArgv").mockResolvedValue({ exitCode: 0, outputTail: "" });
	const manager = new ExecSessionManager(() => {});
	const registerTool = vi.fn();
	await createCodexToolsExtension(
		{
			cwd,
			settings,
			session: () => ({ cwd, id: "windows" }) as SandboxSession,
			mode: () => "workspace-write",
			modelShell: { kind: "bash", config: () => config },
		},
		() => manager,
		false,
	).factory({ registerTool } as never);
	const tool = registerTool.mock.calls.find(([tool]) => tool.name === "exec_command")?.[0];
	await tool.execute("normal", { cmd: command });
	expect(acl).toHaveBeenCalledWith(
		["bash.exe", "-c", "runner"],
		cwd,
		"windows",
		"workspace-write",
		expect.objectContaining({ codex: true, extraEnv: env }),
	);
	expect(native).not.toHaveBeenCalled();
	await expect(
		tool.execute("escalated", { cmd: command, sandbox_permissions: "require_escalated", justification: "test" }),
	).rejects.toThrow("Escalation is unavailable in the Windows sandbox");
	expect(acl).toHaveBeenCalledOnce();
	expect(native).not.toHaveBeenCalled();
});
