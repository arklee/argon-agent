import { stat } from "node:fs/promises";
import { delimiter } from "node:path";
import { createReadToolDefinition, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { supportsCodexTools } from "./codex-support.ts";
import type { ExecResult, ExecSessionManager } from "./exec-session-manager.ts";
import { type ShellHost, sandboxFor } from "./sandbox.ts";
import { spawnSandboxedArgv } from "./sandbox-driver.ts";
import { resolveExecWorkdir, resolveToolPath } from "./sandbox-policy.ts";
import { powerShellCommand, resolveModelShell, shellSpawnSpec } from "./shell-spawn.ts";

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

const completionHint =
	"Exits are reported automatically. If the user interrupts, results arrive on their next message. Do not poll for exit.";

function commandResult(result: ExecResult, automatic: boolean) {
	const status =
		result.session_id !== undefined
			? `Process running with session ID ${result.session_id}. ${automatic ? completionHint : "Use write_stdin for more output."}`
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

export function createCodexToolsExtension(
	host: ShellHost,
	getManager: () => ExecSessionManager | undefined,
	automatic = true,
	/** Argon's own rg / fd, appended to PATH so a model following Codex's "prefer rg" advice finds one. */
	toolsBin?: string,
) {
	return {
		name: "codex-tools",
		builtin: true,
		replaceable: true,
		factory(pi) {
			const shell = host.modelShell ?? resolveModelShell({});
			const powershell = shell.kind === "powershell";
			function manager() {
				const current = getManager();
				if (!current) throw new Error("Session unavailable");
				return current;
			}
			if (automatic) {
				pi.on("before_agent_start", () => {
					const shells = getManager()?.takeBriefing();
					if (!shells) return;
					const lines = shells.map(({ id, cmd, exitCode }) => {
						const status = exitCode === undefined ? "running" : `exit ${exitCode}, result pending`;
						const command = cmd.length > 512 ? `${cmd.slice(0, 509)}...` : cmd;
						return `- ${id}: ${status} ${JSON.stringify(command)}`;
					});
					const content = ["Background shells in this session:", ...lines, completionHint].join("\n");
					return { message: { customType: "argon.exec_briefing", content, display: false } };
				});
			}
			pi.registerTool({
				name: "exec_command",
				label: "exec_command",
				defaultActive: false,
				// Codex VM includes only the first 100 characters in the tool summary.
				description: automatic
					? "Run a shell command. Exits are reported automatically. Do not poll. Continue work or end the turn."
					: "Run a shell command. Poll a running session_id with write_stdin before ending your turn.",
				promptSnippet: "Run commands, search and read files",
				promptGuidelines: [
					...(powershell
						? [
								"The shell is PowerShell. Use single quotes or single-quoted here-strings (@'...'@) for literal text instead of <<'EOF'. Check native exit codes with $LASTEXITCODE and use curl.exe instead of the curl alias.",
							]
						: []),
					"Use exec_command with rg, rg --files or cat for search and text files. Limit large output at the source.",
					"Quote shell arguments for the target shell. JSON.stringify is not shell escaping; beware of backticks and $() in interpolated text.",
					"Check exit_code even if the tool succeeded. For interactive input, set tty: true and send chars with write_stdin.",
					...(automatic ? [completionHint] : []),
				],
				parameters: Type.Object(
					{
						cmd: Type.String({ minLength: 1 }),
						tty: Type.Optional(
							Type.Boolean({
								description:
									"Allocate a pseudo-terminal for programs that need one (REPLs, prompts). Default false: pipes.",
							}),
						),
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
					if (escalated && support.mechanism === "windows-acl")
						throw new Error("Escalation is unavailable in the Windows sandbox");
					const config = shell.config();
					const command = powershell
						? powerShellCommand(config, input.cmd)
						: host.commandPrefix
							? `${host.commandPrefix}\n${input.cmd}`
							: input.cmd;
					const path = process.env.PATH ?? "";
					const env = {
						...process.env,
						...(toolsBin && !path.split(delimiter).includes(toolsBin)
							? { PATH: path ? `${path}${delimiter}${toolsBin}` : toolsBin }
							: {}),
						TERM: "dumb",
						COLORTERM: "",
						LANG: "C.UTF-8",
						LC_CTYPE: "C.UTF-8",
						LC_ALL: "C.UTF-8",
						NO_COLOR: "1",
						PAGER: "cat",
						GIT_PAGER: "cat",
						GH_PAGER: "cat",
						GIT_TERMINAL_PROMPT: "0",
					};
					const result = await manager().start(
						(processSignal, onData, setInput) => {
							const ptyInput = input.tty ? setInput : undefined;
							const options = { ptyInput, onData, signal: processSignal, env, cleanupGroup: true };
							if (mode === "full-access") {
								const spec = shellSpawnSpec(config, command);
								return spawnSandboxedArgv(spec.argv, cwd, { ...options, env: { ...env, ...spec.env } });
							}
							return sandboxFor(host.settings)
								.operations(
									{ session, toolCallId: id, codex: true, ptyInput },
									config,
									escalated ? "full-write-keep-read-deny" : mode,
								)
								.exec(command, cwd, options);
						},
						input,
						signal,
						automatic ? { toolCallId: id, cmd: input.cmd, max_output_tokens: input.max_output_tokens } : undefined,
						{ tty: input.tty ?? false, mode, escalated },
					);
					return commandResult(result, automatic);
				},
			});
			pi.registerTool({
				name: "write_stdin",
				label: "write_stdin",
				defaultActive: false,
				description: "Send chars to a tty or poll for output. Pass only session_id and terminate: true to stop it.",
				parameters: Type.Object(
					{
						session_id: Type.Integer(),
						chars: Type.Optional(
							Type.String({ description: "Input for tty processes. Omit or pass an empty string to poll." }),
						),
						...waitOptions,
						terminate: Type.Optional(Type.Boolean()),
					},
					{ additionalProperties: false },
				),
				outputSchema,
				async execute(_id, input, signal) {
					if (input.chars && host.inPlanMode?.()) throw new Error("Plan Mode does not allow stdin");
					if (input.terminate && Object.keys(input).some((key) => key !== "terminate" && key !== "session_id"))
						throw new Error("Pass only session_id and terminate: true to stop a process");
					return commandResult(await manager().poll(input, signal), automatic);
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
	} satisfies InlineExtension;
}
