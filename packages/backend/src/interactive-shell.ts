import { resolve } from "node:path";
import type { PermissionMode } from "@argon/shared";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type SandboxSession, sandboxFor } from "./sandbox.ts";
import type { ArgonSettingsStore } from "./settings.ts";
import type { AgentExecResult, TerminalManager } from "./terminals.ts";

export interface InteractiveShellHost {
	getTerminals(): TerminalManager | undefined;
	mode(): PermissionMode;
	session(): SandboxSession;
	settings: ArgonSettingsStore;
	cwd: string;
}

function formatResultText(result: AgentExecResult): string {
	const header =
		result.status === "completed"
			? `[terminal ${result.terminalId} exited with code ${result.exitCode ?? 0}]`
			: result.status === "exited"
				? `[terminal ${result.terminalId} exited${result.exitCode !== undefined ? ` with code ${result.exitCode}` : ""}]`
				: `[terminal ${result.terminalId} is still running; use write_stdin with terminal_id "${result.terminalId}" to send input or poll for more output]`;
	return result.output ? `${header}\n${result.output}` : header;
}

export function createInteractiveShellExtension(host: InteractiveShellHost): InlineExtension {
	return {
		name: "interactive-shell",
		builtin: true,
		replaceable: true,
		factory(pi) {
			const terminals = host.getTerminals();
			if (!terminals?.available) return;

			pi.registerTool({
				name: "exec_command",
				label: "Exec Command",
				description:
					"Execute a command in a persistent interactive PTY terminal visible in the user's Terminal panel. Returns when the command finishes or after yield_time_ms if it is still running (returning a terminal_id for follow-up via write_stdin).",
				promptSnippet: "Run shell commands in a persistent interactive PTY terminal",
				promptGuidelines: [
					"Use exec_command to run shell commands. Fast commands complete and return their output; long-running or interactive commands return status 'running' with a terminal_id so you can interact with them or poll output via write_stdin.",
				],
				parameters: Type.Object(
					{
						cmd: Type.String({ minLength: 1, maxLength: 50_000 }),
						workdir: Type.Optional(Type.String({ maxLength: 4000 })),
						yield_time_ms: Type.Optional(Type.Number({ minimum: 500, maximum: 60_000 })),
						max_output_chars: Type.Optional(Type.Number({ minimum: 1_000, maximum: 100_000 })),
						dangerouslyDisableSandbox: Type.Optional(
							Type.Boolean({
								description:
									"Use only after a command failed because of the sandbox and it genuinely needs access outside it; the user will be asked.",
							}),
						),
					},
					{ additionalProperties: false },
				),
				async execute(toolCallId, params, signal) {
					const tm = host.getTerminals();
					if (!tm?.available) throw new Error("Terminal support is unavailable");
					const s = host.session();
					const targetCwd = params.workdir ? resolve(host.cwd, params.workdir) : host.cwd;
					const sandboxed = host.mode() !== "auto" && params.dangerouslyDisableSandbox !== true;
					const sandbox = sandboxed ? sandboxFor(host.settings) : undefined;
					const finishAttribution = sandbox?.attribution.start({ session: s, toolCallId, signal });
					try {
						const result = await tm.runAgentCommand({
							sessionId: s.id,
							cwd: targetCwd,
							command: params.cmd,
							yieldMs: params.yield_time_ms,
							maxOutputChars: params.max_output_chars,
							sandboxed,
							sandboxWrap: sandbox ? (cmd) => sandbox.wrapCommand(targetCwd, cmd, signal) : undefined,
							signal,
						});
						return {
							content: [{ type: "text", text: formatResultText(result) }],
							details: { ...result, sandboxed },
						};
					} finally {
						finishAttribution?.();
					}
				},
			});

			pi.registerTool({
				name: "write_stdin",
				label: "Write Stdin",
				description:
					"Send input characters (or empty string to poll) to a running interactive PTY terminal started by exec_command.",
				promptSnippet: "Send stdin or poll output of a running PTY terminal",
				parameters: Type.Object(
					{
						terminal_id: Type.String({ minLength: 1, maxLength: 200 }),
						chars: Type.Optional(Type.String({ maxLength: 50_000 })),
						yield_time_ms: Type.Optional(Type.Number({ minimum: 500, maximum: 60_000 })),
						max_output_chars: Type.Optional(Type.Number({ minimum: 1_000, maximum: 100_000 })),
					},
					{ additionalProperties: false },
				),
				async execute(_toolCallId, params, signal) {
					const tm = host.getTerminals();
					if (!tm?.available) throw new Error("Terminal support is unavailable");
					const s = host.session();
					const result = await tm.writeAgentStdin({
						sessionId: s.id,
						terminalId: params.terminal_id,
						chars: params.chars,
						yieldMs: params.yield_time_ms,
						maxOutputChars: params.max_output_chars,
						signal,
					});
					return {
						content: [{ type: "text", text: formatResultText(result) }],
						details: result,
					};
				},
			});
		},
	};
}
