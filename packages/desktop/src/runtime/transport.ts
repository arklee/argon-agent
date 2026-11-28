import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { WslTarget } from "@argon/shared";
import { classifySshFailure, sshArguments } from "../ssh.ts";
import { wslArgs } from "../wsl.ts";
import { installExitMessage, resumeOffset } from "./model.ts";

// OpenSSH joins remote argv into a shell command: quote every word, including sh -c's script.
const quote = (word: string) => `'${word.replaceAll("'", "'\\''")}'`;
export function createRuntimeTransport(packaged: boolean, env: NodeJS.ProcessEnv, spawnProcess = spawn) {
	async function run(alias: string | WslTarget, args: string[], input = Readable.from([]), timeout = 120_000) {
		if (typeof alias === "string" && (!alias || alias.startsWith("-"))) throw new Error("Invalid SSH alias");
		const child = spawnProcess(
			typeof alias === "string" ? "ssh" : "wsl.exe",
			typeof alias === "string"
				? [...sshArguments(packaged, env), alias, args.map(quote).join(" ")]
				: wslArgs(alias, args[0] === ".argon/current/bin/argon" ? [...args, "--home", ".argon"] : args),
			{
				windowsHide: true,
				env,
				stdio: "pipe",
			},
		);
		let stdout = "",
			stderr = "",
			timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGKILL");
		}, timeout);
		const capture = (kind: "stdout" | "stderr", chunk: Buffer) => {
			if (kind === "stdout") stdout += chunk.toString();
			else stderr += chunk.toString();
			if (stdout.length + stderr.length > 1024 * 1024) child.kill("SIGKILL");
		};
		child.stdout.on("data", (data: Buffer) => capture("stdout", data));
		child.stderr.on("data", (data: Buffer) => capture("stderr", data));
		const closed = new Promise<number | null>((resolve, reject) => {
			child.once("error", () =>
				reject(new Error(typeof alias === "string" ? "Could not launch SSH" : "WSL could not be launched")),
			);
			child.once("close", resolve);
		});
		try {
			const [exit, written] = await Promise.allSettled([closed, pipeline(input, child.stdin)]);
			if (timedOut) throw new Error(typeof alias === "string" ? "SSH command timed out" : "WSL command timed out");
			if (exit.status === "rejected") throw exit.reason;
			if (exit.value === 0 && written.status === "rejected")
				throw new Error(typeof alias === "string" ? "SSH upload failed" : "WSL upload failed");
			return { code: exit.value, stdout, stderr };
		} finally {
			clearTimeout(timer);
			child.kill();
		}
	}
	function failure(target: string | WslTarget, code: number | null, stderr: string) {
		return typeof target === "string"
			? classifySshFailure(code, stderr)
			: new Error("WSL command failed; check the distribution and Linux user");
	}
	async function checked(alias: string | WslTarget, args: string[], input?: Readable) {
		const result = await run(alias, args, input);
		if (result.code !== 0) throw failure(alias, result.code, result.stderr);
		return result.stdout;
	}
	return {
		probe: (alias: string | WslTarget, script: string) => checked(alias, ["sh", "-s"], Readable.from([script])),
		async upload(
			alias: string | WslTarget,
			file: string,
			path: string,
			size: number,
			progress: (done: number) => void,
		) {
			if (!/^argon-runtime-[0-9A-Za-z.-]+-linux-(x64|arm64)\.tar\.gz$/.test(file))
				throw new Error("Invalid runtime filename");
			const part = `${file}.part`;
			const offset = resumeOffset(
				await checked(alias, [
					"sh",
					"-c",
					'mkdir -p -m 700 "$HOME/.argon/staging" && wc -c < "$HOME/.argon/staging/$1" 2>/dev/null || echo 0',
					"sh",
					part,
				]),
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
			);
			const results = await Promise.allSettled([sending, feeding]);
			const result = results[0];
			if (result.status === "rejected") throw result.reason;
			if (result.value.code !== 0) throw failure(alias, result.value.code, result.value.stderr);
			if (results[1].status === "rejected") throw new Error("Runtime upload failed");
			progress(size);
		},
		async bootstrap(alias: string | WslTarget, script: string, args: string[]) {
			const result = await run(alias, ["sh", "-s", "--", ...args], Readable.from([script]), 10 * 60_000);
			if (result.code === 255) throw failure(alias, result.code, result.stderr);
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
		async restart(alias: string | WslTarget) {
			for (const args of [["stop"], ["wait-stopped", "--timeout", "30"]]) {
				const result = await run(alias, [".argon/current/bin/argon", ...args]);
				if (args[0] === "wait-stopped" && result.code === 6) throw new Error("Stop not confirmed");
				if (result.code !== 0) throw failure(alias, result.code, result.stderr);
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
				await checked(alias, [
					"sh",
					"-c",
					'if [ -f "$HOME/.argon/run/wsl-keeper.lock" ]; then flock -w 10 "$HOME/.argon/run/wsl-keeper.lock" true; fi',
				]);
			}
		},
	};
}
