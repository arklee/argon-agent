import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { CODEX_TOOLS_SUPPORTED } from "../src/codex-support.ts";
import { createCodexToolsExtension } from "../src/codex-tools.ts";
import { ExecSessionManager } from "../src/exec-session-manager.ts";
import { InteractionBroker } from "../src/interactions.ts";
import { SessionRegistry } from "../src/registry.ts";
import { sandboxFor } from "../src/sandbox.ts";
import { loadExecPty, ORPHANS_STOPPED, spawnSandboxedArgv } from "../src/sandbox-driver.ts";
import { ArgonSettingsStore } from "../src/settings.ts";
import * as shells from "../src/shell-spawn.ts";

vi.mock("../src/magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));

it("briefs automatic runs only when background shell state changes", async () => {
	const manager = new ExecSessionManager(vi.fn(), vi.fn());
	let available = false;
	const extension = (automatic: boolean) =>
		createCodexToolsExtension(
			{ cwd: process.cwd() } as Parameters<typeof createCodexToolsExtension>[0],
			() => (available ? manager : undefined),
			automatic,
		);
	const on = vi.fn();
	const pi = { on, registerTool: vi.fn() } as unknown as Parameters<ReturnType<typeof extension>["factory"]>[0];
	await extension(false).factory(pi);
	expect(on).not.toHaveBeenCalled();
	await extension(true).factory(pi);
	expect(on).toHaveBeenCalledWith("before_agent_start", expect.any(Function));
	const brief = on.mock.calls[0]![1];
	expect(brief()).toBeUndefined();
	available = true;
	expect(brief()).toBeUndefined();
	const pending = Promise.withResolvers<{ exitCode: number }>();
	vi.useFakeTimers();
	try {
		const cmd = "x".repeat(513);
		const start = manager.start(() => pending.promise, { yield_time_ms: 1 }, undefined, { toolCallId: "shell", cmd });
		await vi.advanceTimersByTimeAsync(250);
		const { session_id: id } = await start;
		const message = brief().message;
		expect(message).toMatchObject({ customType: "argon.exec_briefing", display: false });
		expect(message.content.split("\n")).toEqual([
			"Background shells in this session:",
			`- ${id}: running "${cmd.slice(0, 509)}..."`,
			expect.stringContaining("reported automatically"),
		]);
		expect(brief()).toBeUndefined();
		pending.resolve({ exitCode: 7 });
		await vi.advanceTimersByTimeAsync(0);
		expect(brief().message.content).toContain(`- ${id}: exit 7, result pending "`);
		expect(brief()).toBeUndefined();
		manager.takeCompletions();
		expect(brief()).toBeUndefined();
	} finally {
		pending.resolve({ exitCode: 0 });
		await manager.dispose();
		vi.useRealTimers();
	}
});

it.skipIf(!CODEX_TOOLS_SUPPORTED)(
	"runs Codex shell and image tools through pi, including model changes and one-shot approvals",
	async () => {
		const root = await mkdtemp(join(tmpdir(), "argon-exec-"));
		const home = join(root, "home");
		const cwd = join(root, "project");
		await mkdir(join(cwd, "sub"), { recursive: true });
		const pixel = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAF0lEQVR4nGP4z8BAEiJN9aiGUQ1DSgMAkPn/Afnh+ngAAAAASUVORK5CYII=",
			"base64",
		);
		await writeFile(join(cwd, "sub/pixel.png"), pixel);
		const registry = await SessionRegistry.create({
			agentDir: join(home, "agent"),
			argonHome: home,
			settings: new ArgonSettingsStore(home),
		});
		try {
			const faux = fauxProvider({
				provider: "codex-test",
				api: "codex-test",
				models: [
					{ id: "vision", input: ["text", "image"] },
					{ id: "text", input: ["text"] },
				],
			});
			registry.modelRuntime.registerNativeProvider(faux.provider);
			await registry.applyPreset({ presetId: "codex" });
			const managed = await registry.create(cwd);
			managed.rename("Integration test");
			expect(managed.sessionPath).toContain(join(globalThis.process.env.ARGON_HOME!, "agent", "sessions"));
			await managed.setModel({ provider: "codex-test", id: faux.getModel().id }, registry.modelRuntime);
			const session = (managed as unknown as { session: AgentSession }).session;
			const tools = session.getActiveToolNames();
			expect(tools).toEqual(
				expect.arrayContaining(["exec_command", "write_stdin", "view_image", "exec", "wait", "apply_patch"]),
			);
			for (const name of ["bash", "read", "edit", "write"]) expect(tools).not.toContain(name);
			let turn = 0;
			async function exec(code: string) {
				const id = `exec-${++turn}`;
				faux.setResponses([fauxAssistantMessage([fauxToolCall("exec", { code }, { id })]), fauxAssistantMessage("ok")]);
				await session.prompt(`Test ${id}`);
				const result = session.messages.findLast((m) => m.role === "toolResult" && m.toolCallId === id);
				if (result?.role !== "toolResult") throw new Error(`Missing result ${id}`);
				return result.content.map((block) => (block.type === "text" ? block.text : block.mimeType)).join("\n");
			}
			const first = await exec(`// @exec: {"max_output_tokens": 1000}
			const r = await tools.exec_command({cmd:'printf first; sleep 1; printf last; exit 7', workdir:'sub', yield_time_ms:250});
			text('running:' + r.session_id + ':' + r.output)`);
			expect(first).toMatch(/running:\d+:first/);
			const handle = /running:(\d+)/.exec(first)![1];
			expect(
				await exec(
					`const r = await tools.write_stdin({ session_id:${handle}, chars:'' }); text(r.exit_code + ':' + r.output)`,
				),
			).toContain("7:last");
			const background = await exec(
				`text((await tools.exec_command({cmd:'printf start; sleep 1; printf tail; exit 3',yield_time_ms:250})).session_id)`,
			);
			const process = () =>
				Object.values(managed.snapshot().state.tools).find(
					(t) => t.process && background.includes(String(t.process.id)),
				)?.process;
			expect(process()).toMatchObject({ status: "running", output: "start" });
			faux.setResponses([fauxAssistantMessage("resumed")]);
			await vi.waitFor(
				() => {
					const completed = process();
					expect(completed).toMatchObject({ status: "failed", exitCode: 3 });
					// The sandbox driver can append a cleanup notice after the command's final chunk.
					expect(["starttail", `starttail${ORPHANS_STOPPED}`]).toContain(completed?.output);
					expect(
						session.messages.filter((m) => m.role === "custom" && m.customType === "argon.exec_completion"),
					).toHaveLength(1);
					expect(session.isIdle).toBe(true);
				},
				{ timeout: 5000 },
			);
			expect(
				managed.snapshot().state.items.some((item) => item.kind === "notice" && item.title === "argon.exec_completion"),
			).toBe(false);
			expect(
				await exec(`text(await tools.apply_patch('*** Begin Patch\\n*** Add File: hello.txt\\n+ok\\n*** End Patch'))`),
			).toContain("Success");
			expect(await readFile(join(cwd, "hello.txt"), "utf8")).toContain("ok");
			const view = (path: string) => exec(`image(await tools.view_image({path:${JSON.stringify(path)}}))`);
			await managed.setModel({ provider: "codex-test", id: "text" }, registry.modelRuntime);
			expect(session.getActiveToolNames()).not.toContain("view_image");
			expect(session.getActiveToolNames()).toContain("exec_command");
			expect(await exec(`text(typeof tools.view_image)`)).toContain("undefined");
			await managed.setModel({ provider: "codex-test", id: "vision" }, registry.modelRuntime);
			expect(session.getActiveToolNames()).toContain("view_image");
			expect(await view("sub/pixel.png")).toContain("image/png");
			await writeFile(join(cwd, "large.png"), pixel);
			await truncate(join(cwd, "large.png"), 10 * 1024 * 1024 + 1);
			for (const path of ["large.png", "sub"]) expect(await view(path)).toContain("regular image file up to 10 MiB");
			await writeFile(join(cwd, "plain.txt"), "not an image");
			await writeFile(join(cwd, "broken.png"), pixel.subarray(0, 33));
			for (const path of ["plain.txt", "broken.png"])
				expect(await view(path)).toContain("Unsupported or invalid image");

			const protectedImage = join(home, "private.png");
			await writeFile(protectedImage, pixel);
			await symlink(protectedImage, join(cwd, "alias.png"));
			for (const path of [protectedImage, "alias.png"]) {
				const pendingImage = view(path);
				await vi.waitFor(() => expect(managed.snapshot().state.pendingInteractions).toHaveLength(1));
				const approval = managed.snapshot().state.pendingInteractions[0]!;
				expect(approval).toMatchObject({ kind: "tool_approval", onceOnly: true, toolName: "view_image" });
				expect(managed.respond(approval.id, { decision: "deny" })).toBe(true);
				expect(await pendingImage).toContain("Denied by user");
			}
			// Even an older client replying allow_session to a one-shot request cannot persist it.
			for (const decision of ["allow_session", "deny"] as const) {
				const pendingApproval = exec(
					`text((await tools.exec_command({cmd:'printf approved', sandbox_permissions:'require_escalated', justification:'test escalation'})).output)`,
				);
				await vi.waitFor(() => expect(managed.snapshot().state.pendingInteractions).toHaveLength(1));
				const approval = managed.snapshot().state.pendingInteractions[0]!;
				expect(approval).toMatchObject({
					kind: "tool_approval",
					onceOnly: true,
					toolName: "exec_command",
					justification: "test escalation",
				});
				expect(managed.respond(approval.id, { decision })).toBe(true);
				expect(await pendingApproval).toContain(decision === "deny" ? "Denied by user" : "approved");
			}
			const pending = await exec(
				`text('id:' + (await tools.exec_command({cmd:'sleep 60',yield_time_ms:250})).session_id)`,
			);
			expect(pending).toMatch(/id:\d+/);
			managed.setPlanMode(true);
			expect(await exec(`text(await tools.write_stdin({ session_id:${/id:(\d+)/.exec(pending)![1]} }))`)).toContain(
				"stopped when shell tools were turned off",
			);
			expect(await exec(`text((await tools.exec_command({cmd:'echo nope > forbidden'})).exit_code)`)).toMatch(
				/\n[1-9]\d*$/,
			);
			await expect(readFile(join(cwd, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
			await registry.applyPreset({ presetId: "traditional" });
			expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["bash", "read", "edit", "write"]));
			for (const name of ["exec_command", "write_stdin", "view_image"])
				expect(session.getActiveToolNames()).not.toContain(name);
		} finally {
			vi.restoreAllMocks();
			await registry.dispose();
			await rm(root, { recursive: true, force: true });
		}
	},
	20_000,
);

const ptyAvailable = CODEX_TOOLS_SUPPORTED && Boolean(await loadExecPty().catch(() => undefined));
for (const mode of ["full-access", "workspace-write"] as const) {
	it.skipIf(
		!ptyAvailable ||
			(mode === "workspace-write" &&
				process.platform === "darwin" &&
				spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]).status !== 0),
	)(`reads PTY stdin through Codex tools in ${mode}`, async () => {
		const root = await mkdtemp(join(tmpdir(), "argon-pty-"));
		const cwd = join(root, "project");
		const home = join(root, "home");
		const settings = new ArgonSettingsStore(home);
		const manager = new ExecSessionManager(vi.fn());
		try {
			await mkdir(cwd);
			await mkdir(home);
			const broker = new InteractionBroker({ onRequested: vi.fn(), onResolved: vi.fn() });
			const extension = createCodexToolsExtension(
				{ cwd, settings, mode: () => mode, session: () => ({ id: "pty", cwd, broker, allowedDomains: new Set() }) },
				() => manager,
				true,
				join(root, "tools-bin"),
			);
			const registerTool = vi.fn();
			await extension.factory({ registerTool, on: vi.fn() } as unknown as Parameters<typeof extension.factory>[0]);
			const execute = (name: string, input: object) =>
				registerTool.mock.calls.find(([tool]) => tool.name === name)![0].execute(name, input);
			// The temporary directory is writable, but Argon home outside cwd is explicitly protected.
			const probe = mode === "workspace-write" ? "if touch ../home/forbidden; then exit 42; fi; " : "";
			const cmd = `${probe}case "$PATH" in *:${join(root, "tools-bin")}) echo path-ok;; esac; read x; echo got:$x`;
			const start = await execute("exec_command", { cmd, tty: true, yield_time_ms: 500 });
			expect(start.details.session_id).toEqual(expect.any(Number));
			const result = await execute("write_stdin", {
				session_id: start.details.session_id,
				chars: "hi\n",
				yield_time_ms: 3000,
			});
			expect(result.details.exit_code).toBe(0);
			expect(result.details.output).toContain("got:hi\n");
			expect(`${start.details.output}${result.details.output}`).toContain("path-ok");
			if (mode === "workspace-write")
				await expect(readFile(join(home, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			await manager.dispose();
			await sandboxFor(settings).dispose();
			await rm(root, { recursive: true, force: true });
		}
	});
}

it.skipIf(!ptyAvailable)("kills PTY groups on timeout and abort", async () => {
	for (const abort of [true, false]) {
		const controller = new AbortController();
		const result = spawnSandboxedArgv(["/bin/sh", "-c", "read x"], process.cwd(), {
			signal: controller.signal,
			timeout: abort ? 3 : 0.1,
			cleanupGroup: true,
			onData: vi.fn(),
			ptyInput: () => {
				if (abort) controller.abort();
			},
		});
		await expect(result).rejects.toThrow(abort ? "aborted" : "timeout:0.1");
	}
});

it("keeps the model shell across setting changes until the session reloads", async () => {
	const root = await mkdtemp(join(tmpdir(), "argon-shell-"));
	const settings = new ArgonSettingsStore(root);
	const registry = await SessionRegistry.create({ agentDir: join(root, "agent"), argonHome: root, settings });
	const resolve = shells.resolveModelShell;
	const missing = vi.fn(() => {
		throw new Error("Missing executable");
	});
	const spy = vi.spyOn(shells, "resolveModelShell").mockImplementation((options) =>
		resolve({
			...options,
			platform: "win32",
			bash: missing,
			powershell: missing,
		}),
	);
	try {
		await settings.update({ windowsShell: "powershell" });
		await registry.applyPreset({ presetId: "traditional" });
		const managed = await registry.create(root);
		const session = managed as unknown as { session: AgentSession; reload(): Promise<void>; applyToolSet(): void };
		const active = () =>
			session.session.getActiveToolNames().filter((name) => name === "powershell" || name === "bash");
		expect(active()).toEqual(["powershell"]);
		await settings.update({ windowsShell: "bash" });
		session.applyToolSet();
		expect(active()).toEqual(["powershell"]);
		expect(spy).toHaveBeenCalledTimes(1);
		await session.reload();
		expect(active()).toEqual(["bash"]);
		expect(spy).toHaveBeenCalledTimes(2);
		expect(missing).not.toHaveBeenCalled();
	} finally {
		spy.mockRestore();
		await registry.dispose();
		await rm(root, { recursive: true, force: true });
	}
});
