import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { CODEX_TOOLS_SUPPORTED } from "../src/codex-support.ts";
import { SessionRegistry } from "../src/registry.ts";
import { ArgonSettingsStore } from "../src/settings.ts";

vi.mock("../src/magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));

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
			vi.spyOn(managed as unknown as { maybeNameSession(): Promise<void> }, "maybeNameSession").mockResolvedValue(
				undefined,
			);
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
				"Unknown or expired",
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
