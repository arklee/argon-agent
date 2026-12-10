import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { WslTarget } from "@argon/shared";
import { classifySshFailure, type createSsh, type SshClientOptions, sshArguments } from "../ssh.ts";
import { wslArgs } from "../wsl.ts";
import { installExitMessage, resumeOffset } from "./model.ts";

// OpenSSH joins remote argv into a shell command: quote every word, including sh -c's script.
const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
export function createRuntimeTransport(
	packaged: boolean,
	env: NodeJS.ProcessEnv,
	spawnProcess = spawn,
	sshOptions?: SshClientOptions,
	ssh?: ReturnType<typeof createSsh>,
) {
	async function run(
		alias: string | WslTarget,
		args: string[],
		input = Readable.from([]),
		timeout = 120_000,
		connectionId = "",
	) {
		if (typeof alias === "string" && (!alias || alias.startsWith("-"))) throw new Error("Invalid SSH alias");
		let timer: NodeJS.Timeout | undefined;
		let timedOut = false;
		let child: ChildProcessWithoutNullStreams | undefined;

		const startTimer = () => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				timedOut = true;
				child?.kill("SIGKILL");
			}, timeout);
		};
		const pauseTimer = () => {
			clearTimeout(timer);
			timer = undefined;
		};

		const sshConfig = typeof alias === "string" && sshOptions?.askpass ? await ssh?.prepare(alias) : undefined;
		const askpassSession =
			typeof alias === "string" && sshOptions?.askpass
				? sshOptions.askpass.createSession(
						{
							connectionId,
							alias,
							canInstallKey: false,
							passwordPrompt: sshConfig?.passwordPrompt,
							onPauseTimeout: pauseTimer,
							onResumeTimeout: startTimer,
						},
						env,
					)
				: undefined;

		const proc = spawnProcess(
			typeof alias === "string" ? "ssh" : "wsl.exe",
			typeof alias === "string"
				? [...(sshConfig?.args ?? sshArguments(packaged, env)), alias, args.map(quote).join(" ")]
				: wslArgs(alias, args[0] === ".argon/current/bin/argon" ? [...args, "--home", ".argon"] : args),
			{
				windowsHide: true,
				env: askpassSession ? askpassSession.env : env,
				stdio: "pipe",
			},
		);
		child = proc;
		let stdout = "",
			stderr = "";
		startTimer();
		const capture = (kind: "stdout" | "stderr", chunk: Buffer) => {
			if (kind === "stdout") stdout += chunk.toString();
			else stderr += chunk.toString();
			if (stdout.length + stderr.length > 1024 * 1024) proc.kill("SIGKILL");
		};
		proc.stdout.on("data", (data: Buffer) => capture("stdout", data));
		proc.stderr.on("data", (data: Buffer) => capture("stderr", data));
		const closed = new Promise<number | null>((resolve, reject) => {
			proc.once("error", () =>
				reject(new Error(typeof alias === "string" ? "Could not launch SSH" : "WSL could not be launched")),
			);
			proc.once("close", resolve);
		});
		try {
			const [exit, written] = await Promise.allSettled([closed, pipeline(input, proc.stdin)]);
			if (timedOut) throw new Error(typeof alias === "string" ? "SSH command timed out" : "WSL command timed out");
			if (exit.status === "rejected") throw exit.reason;
			if (exit.value === 0 && written.status === "rejected")
				throw new Error(typeof alias === "string" ? "SSH upload failed" : "WSL upload failed");
			if (typeof alias === "string" && askpassSession) {
				if (
					exit.value === 255 &&
					askpassSession.outcome.usedStoredPassword &&
					/Permission denied|Authentication failed/i.test(stderr) &&
					connectionId
				) {
					await sshOptions?.secrets?.markRejected(connectionId);
				} else if (exit.value !== null && exit.value !== 255 && askpassSession.outcome.passwordToSave && connectionId) {
					await sshOptions?.secrets?.savePassword(connectionId, askpassSession.outcome.passwordToSave);
				}
			}
			return { code: exit.value, stdout, stderr, outcome: askpassSession?.outcome };
		} finally {
			pauseTimer();
			askpassSession?.dispose();
			child.kill();
		}
	}
	function failure(
		target: string | WslTarget,
		code: number | null,
		stderr: string,
		outcome?: import("../ssh-askpass.ts").AskpassSessionOutcome,
	) {
		return typeof target === "string"
			? classifySshFailure(code, stderr, undefined, outcome)
			: new Error("WSL command failed; check the distribution and Linux user");
	}
	async function checked(alias: string | WslTarget, args: string[], input?: Readable, connectionId?: string) {
		const result = await run(alias, args, input, 120_000, connectionId);
		if (result.code !== 0) throw failure(alias, result.code, result.stderr, result.outcome);
		return result.stdout;
	}
	return {
		probe: (alias: string | WslTarget, script: string, connectionId?: string) =>
			checked(alias, ["sh", "-s"], Readable.from([script]), connectionId),
		async upload(
			alias: string | WslTarget,
			file: string,
			path: string,
			size: number,
			progress: (done: number) => void,
			connectionId?: string,
		) {
			if (!/^argon-runtime-[0-9A-Za-z.-]+-linux-(x64|arm64)\.tar\.gz$/.test(file))
				throw new Error("Invalid runtime filename");
			const part = `${file}.part`;
			const offset = resumeOffset(
				await checked(
					alias,
					[
						"sh",
						"-c",
						'mkdir -p -m 700 "$HOME/.argon/staging" && wc -c < "$HOME/.argon/staging/$1" 2>/dev/null || echo 0',
						"sh",
						part,
					],
					undefined,
					connectionId,
				),
				size,
			);
			progress(offset);
			if (offset === size) return;
			let done = offset,
				last = 0;
			const counter = new Transform({
				transform(chunk: Buffer, _encoding, callback) {
					done += chunk.length;
					if (Date.now() - last >= 100) {
						last = Date.now();
						progress(done);
					}
					callback(null, chunk);
				},
			});
			const source = createReadStream(path, { start: offset });
			const feeding = pipeline(source, counter);
			const sending = run(
				alias,
				["sh", "-c", 'cat >> "$HOME/.argon/staging/$1"', "sh", part],
				counter,
				24 * 60 * 60 * 1000,
				connectionId,
			);
			const results = await Promise.allSettled([sending, feeding]);
			const result = results[0];
			if (result.status === "rejected") throw result.reason;
			if (result.value.code !== 0) throw failure(alias, result.value.code, result.value.stderr, result.value.outcome);
			if (results[1].status === "rejected") throw new Error("Runtime upload failed");
			progress(size);
		},
		async bootstrap(
			alias: string | WslTarget,
			script: string,
			args: string[],
			connectionId?: string,
			reinstall = false,
		) {
			if (reinstall) args = [...args, "--reinstall"];
			const result = await run(alias, ["sh", "-s", "--", ...args], Readable.from([script]), 10 * 60_000, connectionId);
			if (result.code === 255) throw failure(alias, result.code, result.stderr, result.outcome);
			if (result.code !== 0) throw new Error(installExitMessage(result.code));
			let report: Record<string, unknown>;
			try {
				report = JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!);
			} catch {
				throw new Error("Invalid runtime installation response");
			}
			if (
				report.ok !== true ||
				report.version !== args[0] ||
				typeof report.activated !== "boolean" ||
				typeof report.reused !== "boolean"
			)
				throw new Error("Invalid runtime installation response");
		},
		async restart(alias: string | WslTarget, connectionId?: string) {
			for (const args of [["stop"], ["wait-stopped", "--timeout", "30"]]) {
				const result = await run(alias, [".argon/current/bin/argon", ...args], undefined, 120_000, connectionId);
				if (args[0] === "wait-stopped" && result.code === 6) throw new Error("Stop not confirmed");
				if (result.code !== 0) throw failure(alias, result.code, result.stderr, result.outcome);
				let report: Record<string, unknown>;
				try {
					report = JSON.parse(result.stdout);
				} catch {
					throw new Error("Stop not confirmed");
				}
				if (report.ok !== true || (args[0] === "wait-stopped" && report.stopped !== true))
					throw new Error("Stop not confirmed");
			}
			if (typeof alias !== "string") {
				await checked(
					alias,
					[
						"sh",
						"-c",
						'if [ -f "$HOME/.argon/run/wsl-keeper.lock" ]; then flock -w 10 "$HOME/.argon/run/wsl-keeper.lock" true; fi',
					],
					undefined,
					connectionId,
				);
			}
		},
		async forceRestart(alias: string | WslTarget, connectionId?: string) {
			const result = await run(
				alias,
				[".argon/current/bin/argon", "stop", "--force", "--timeout", "30"],
				undefined,
				60_000,
				connectionId,
			);
			if (result.code !== 0) throw failure(alias, result.code, result.stderr, result.outcome);
			let report: Record<string, unknown>;
			try {
				report = JSON.parse(result.stdout);
			} catch {
				throw new Error("Stop not confirmed");
			}
			if (report.ok !== true || report.stopped !== true) throw new Error("Stop not confirmed");
			if (typeof alias !== "string")
				await checked(
					alias,
					[
						"sh",
						"-c",
						'if [ -f "$HOME/.argon/run/wsl-keeper.lock" ]; then flock -w 10 "$HOME/.argon/run/wsl-keeper.lock" true; fi',
					],
					undefined,
					connectionId,
				);
		},
	};
}
