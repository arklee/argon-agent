import { stat } from "node:fs/promises";
import { createReadToolDefinition, getShellConfig, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { supportsCodexTools } from "./codex-support.ts";
import type { ExecResult, ExecSessionManager } from "./exec-session-manager.ts";
import { type ShellHost, sandboxFor } from "./sandbox.ts";
import { spawnSandboxedArgv } from "./sandbox-driver.ts";
import { resolveExecWorkdir, resolveToolPath } from "./sandbox-policy.ts";

const waitOptions = {
	yield_time_ms: Type.Optional(
		Type.Integer({ minimum: 0, description: "Wait for output before returning; not a process timeout." }),
	),
	max_output_tokens: Type.Optional(Type.Integer({ minimum: 1, description: "Output budget (default 10000 tokens)." })),
};
const outputSchema = Type.Object({
	output: Type.String(),
	wall_time_seconds: Type.Number(),
	exit_code: Type.Optional(Type.Integer()),
	session_id: Type.Optional(Type.Integer()),
	original_token_count: Type.Optional(Type.Integer()),
});

function commandResult(result: ExecResult) {
	const status =
		result.session_id !== undefined
			? `Process running with session ID ${result.session_id}`
			: `Process exited with code ${result.exit_code}`;
	return {
		content: [
			{
				type: "text" as const,
				text: `${status}\nWall time: ${result.wall_time_seconds.toFixed(3)} seconds\nOutput:\n${result.output}`,
			},
		],
		structuredContent: { ...result },
		details: result,
	};
}

export function createCodexToolsExtension(host: ShellHost, manager: () => ExecSessionManager): InlineExtension {
	return {
		name: "codex-tools",
		builtin: true,
		replaceable: true,
		factory(pi) {
			pi.registerTool({
				name: "exec_command",
				label: "exec_command",
				defaultActive: false,
				description:
					"Run a shell command using pipes. Returns output and an exit_code or a running process session_id.",
				promptSnippet: "Run commands, search and read files",
				promptGuidelines: [
					"Use exec_command with rg, rg --files or cat for search and text files. Limit large output at the source.",
					"Check exit_code even if the tool succeeded. Poll session_id with write_stdin, not wait. No interactive input.",
				],
				parameters: Type.Object(
					{
						cmd: Type.String({ minLength: 1 }),
						workdir: Type.Optional(
							Type.String({ description: "Directory within the workspace. Defaults to the session cwd." }),
						),
						...waitOptions,
						sandbox_permissions: Type.Optional(
							Type.Union([Type.Literal("use_default"), Type.Literal("require_escalated")]),
						),
						justification: Type.Optional(
							Type.String({ description: "Why this command needs wider permissions after a sandbox denial." }),
						),
					},
					{ additionalProperties: false },
				),
				outputSchema,
				async execute(id, input, signal) {
					const { support } = host.settings;
					if (!supportsCodexTools(support)) throw new Error("Unified exec is unavailable on this backend");
					const session = host.session();
					const cwd =
						input.workdir === undefined
							? session.cwd
							: resolveExecWorkdir(input.workdir, session.cwd, host.settings.argonHome);
					const mode = host.mode();
					const escalated = input.sandbox_permissions === "require_escalated";
					if (escalated && host.inPlanMode?.()) throw new Error("Plan Mode does not allow escalation");
					const command = host.commandPrefix ? `${host.commandPrefix}\n${input.cmd}` : input.cmd;
					const env = {
						...process.env,
						NO_COLOR: "1",
						PAGER: "cat",
						GIT_PAGER: "cat",
						GH_PAGER: "cat",
						GIT_TERMINAL_PROMPT: "0",
					};
					const result = await manager().start(
						(processSignal, onData) => {
							const options = { onData, signal: processSignal, env, cleanupGroup: true };
							if (mode === "full-access") {
								const shell = getShellConfig(host.shellPath);
								return spawnSandboxedArgv([shell.shell, ...shell.args, command], cwd, options);
							}
							return sandboxFor(host.settings)
								.operations(
									{ session, toolCallId: id, codex: true },
									host.shellPath,
									escalated ? "full-write-keep-read-deny" : mode,
								)
								.exec(command, cwd, options);
						},
						input,
						signal,
					);
					return commandResult(result);
				},
			});
			pi.registerTool({
				name: "write_stdin",
				label: "write_stdin",
				defaultActive: false,
				description:
					"Read new output from an exec_command process. Pass only session_id and terminate: true to stop it.",
				parameters: Type.Object(
					{
						session_id: Type.Integer(),
						chars: Type.Optional(Type.Literal("", { description: "Only empty polls are supported." })),
						...waitOptions,
						terminate: Type.Optional(Type.Boolean()),
					},
					{ additionalProperties: false },
				),
				outputSchema,
				async execute(_id, input, signal) {
					if (input.terminate && Object.keys(input).some((key) => key !== "terminate" && key !== "session_id"))
						throw new Error("Pass only session_id and terminate: true to stop a process");
					return commandResult(await manager().poll(input, signal));
				},
			});
			const reader = createReadToolDefinition(host.cwd);
			pi.registerTool({
				name: "view_image",
				label: "view_image",
				defaultActive: false,
				description: "View a local image. In exec, pass the result to image().",
				parameters: Type.Object({ path: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
				outputSchema: Type.Object({ type: Type.Literal("image"), mimeType: Type.String(), data: Type.String() }),
				async execute(id, input, signal, _update, ctx) {
					if (!ctx.model?.input.includes("image")) throw new Error("This model does not support images");
					const path = resolveToolPath(input.path, host.cwd);
					const info = await stat(path);
					if (!info.isFile() || info.size > 10 * 1024 * 1024)
						throw new Error("Expected a regular image file up to 10 MiB");
					const result = await reader.execute(id, { path }, signal, undefined, ctx);
					const image = result.content.find((block) => block.type === "image");
					if (!image) throw new Error("Unsupported or invalid image");
					return { content: [image], structuredContent: { ...image }, details: undefined };
				},
			});
		},
	};
}
