import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, protocolMismatch, type WslTarget } from "@argon/shared";
import { TargetError } from "../../backend/src/remote/gateway.ts";
import keeperSource from "./wsl-keeper.mjs?raw";

const exec = promisify(execFile);
export function validWslTarget(value: unknown): value is WslTarget {
	if (!value || typeof value !== "object") return false;
	const v = value as WslTarget;
	return (
		typeof v.distro === "string" &&
		v.distro.length > 0 &&
		v.distro.length < 256 &&
		![...v.distro].some((c) => c.charCodeAt(0) < 32) &&
		!v.distro.startsWith("-") &&
		typeof v.user === "string" &&
		/^[a-zA-Z_][a-zA-Z0-9_.-]*\$?$/.test(v.user)
	);
}
export function wslArgs(target: WslTarget, args: string[]): string[] {
	if (!validWslTarget(target)) throw new Error("Invalid WSL target");
	return ["-d", target.distro, "-u", target.user, "--cd", "~", "--exec", ...args];
}
export function windowsQuote(value: string): string {
	if ([...value].some((c) => c.charCodeAt(0) < 32)) throw new Error("Invalid Windows argument");
	if (value && !/[\s"]/.test(value)) return value;
	return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}
export function parseWslList(output: Buffer, names?: string[]) {
	const text = output.includes(0) ? output.toString("utf16le") : output.toString("utf8");
	if (names) {
		const ordered = [...names].sort((a, b) => b.length - a.length);
		const versions = new Map<string, number>();
		for (const line of text.split(/\r?\n/).map((l) => l.replace(/^\s*\*?\s*/, ""))) {
			const name = ordered.find((n) => line.startsWith(n) && /^\s/.test(line.slice(n.length)));
			const version = line.match(/\s([12])\s*$/)?.[1];
			if (name && version) versions.set(name, Number(version));
		}
		return names.flatMap((name) => (versions.has(name) ? [{ name, version: versions.get(name)! }] : []));
	}
	return text
		.replace(/^\uFEFF/, "")
		.split(/\r?\n/)
		.flatMap((line) => {
			const match = line.replace(/^\s*\*?\s*/, "").match(/^(.+?)\s+\S+\s+([12])\s*$/);
			return match ? [{ name: match[1]!, version: Number(match[2]) }] : [];
		});
}
// Publish only complete files, including when replacing a helper left by an interrupted older install.
export const installKeeperSource = `import fs from 'node:fs';import {randomUUID} from 'node:crypto';const [p,b]=process.argv.slice(1);const t=p+'.'+randomUUID()+'.tmp';try{fs.writeFileSync(t,Buffer.from(b,'base64'),{flag:'wx',mode:0o600});fs.renameSync(t,p)}finally{try{fs.unlinkSync(t)}catch(e){if(e.code!=='ENOENT')throw e}}`;
export function createWsl(env: NodeJS.ProcessEnv) {
	async function windows(command: string, args: string[]) {
		try {
			return await exec(command, args, {
				env,
				encoding: "buffer",
				windowsHide: true,
				timeout: 60_000,
				maxBuffer: 1024 * 1024,
			});
		} catch (error) {
			const code = (error as { code?: unknown }).code;
			if (code === 3 || code === 5 || code === 6)
				throw new TargetError("WSL service startup is not ready", "unreachable", false);
			if (code === 127) throw new TargetError("Remote Argon runtime is missing", "runtime_missing", true);
			throw new TargetError("WSL command failed; check the distribution and Linux user", "other", true);
		}
	}
	async function run(target: WslTarget, args: string[]) {
		return (await windows("wsl.exe", wslArgs(target, args))).stdout.toString("utf8").trim();
	}
	const distributions = async () => {
		const [verbose, quiet] = await Promise.all([
			windows("wsl.exe", ["--list", "--verbose"]),
			windows("wsl.exe", ["--list", "--quiet"]),
		]);
		const names = (quiet.stdout.includes(0) ? quiet.stdout.toString("utf16le") : quiet.stdout.toString("utf8"))
			.replace(/^\uFEFF/, "")
			.split(/\r?\n/)
			.map((s) => s.trim())
			.filter(Boolean);
		return parseWslList(verbose.stdout, names);
	};
	async function validate(target: WslTarget) {
		if (!validWslTarget(target)) throw new TargetError("Invalid WSL target", "other", true);
		const distro = (await distributions()).find((d) => d.name === target.distro);
		if (!distro) throw new TargetError("WSL distribution is missing", "wsl_missing", true);
		if (distro.version !== 2) throw new TargetError("WSL 2 is required", "unsupported", true);
	}
	async function home(target: WslTarget) {
		const value = await run(target, ["sh", "-c", 'cd "$HOME" && pwd -P']);
		if (!value.startsWith("/") || /[\r\n\0]/.test(value)) throw Error("Invalid WSL home");
		return `${value}/.argon`;
	}
	async function keeperReady(target: WslTarget, root: string, pid: number) {
		try {
			return (
				(await run(target, [
					`${root}/current/node/bin/node`,
					"--input-type=module",
					"-e",
					`import fs from 'node:fs';import {spawnSync} from 'node:child_process';const [h,p]=process.argv.slice(1);try{const s=JSON.parse(fs.readFileSync(h+'/run/service.json'));const k=JSON.parse(fs.readFileSync(h+'/run/wsl-keeper.json'));process.kill(k.pid,0);const locked=spawnSync('flock',['-n',h+'/run/wsl-keeper.lock','true']).status===1;console.log(locked&&k.backendPid===Number(p)&&s.pid===k.backendPid&&s.startedAt===k.startedAt?'ready':'no')}catch{console.log('no')}`,
					root,
					String(pid),
				])) === "ready"
			);
		} catch {
			return false;
		}
	}
	async function keepAlive(target: WslTarget, root: string, pid: number) {
		if (await keeperReady(target, root, pid)) return;
		const hash = createHash("sha256").update(keeperSource).digest("hex").slice(0, 16);
		const script = `${root}/run/wsl-keeper-${hash}.mjs`;
		// Atomic, immutable helper installation inside the already-private service directory.
		await run(target, [
			`${root}/current/node/bin/node`,
			"--input-type=module",
			"-e",
			installKeeperSource,
			script,
			Buffer.from(keeperSource).toString("base64"),
		]);
		const argumentsText = wslArgs(target, [`${root}/current/node/bin/node`, script, root, String(pid)])
			.map(windowsQuote)
			.join(" ");
		// WMI supplies no standard handles. Give wsl valid pipes and drain its output.
		const holder = `$ErrorActionPreference='Stop';$p=New-Object System.Diagnostics.Process;$p.StartInfo.FileName=Join-Path $env:SystemRoot 'System32\\wsl.exe';$p.StartInfo.Arguments=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(argumentsText).toString("base64")}'));$p.StartInfo.UseShellExecute=$false;$p.StartInfo.CreateNoWindow=$true;$p.StartInfo.RedirectStandardInput=$true;$p.StartInfo.RedirectStandardOutput=$true;$p.StartInfo.RedirectStandardError=$true;[void]$p.Start();$p.StandardInput.Close();$o=$p.StandardOutput.ReadToEndAsync();$e=$p.StandardError.ReadToEndAsync();$p.WaitForExit();exit $p.ExitCode`;
		const command = [
			"powershell.exe",
			"-NoProfile",
			"-NonInteractive",
			"-WindowStyle",
			"Hidden",
			"-EncodedCommand",
			Buffer.from(holder, "utf16le").toString("base64"),
		]
			.map(windowsQuote)
			.join(" ");
		const ps = `$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';$s=New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0};$r=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(command).toString("base64")}'));ProcessStartupInformation=$s};if($r.ReturnValue -ne 0){exit 1}`;
		await windows("powershell.exe", [
			"-NoProfile",
			"-NonInteractive",
			"-WindowStyle",
			"Hidden",
			"-EncodedCommand",
			Buffer.from(ps, "utf16le").toString("base64"),
		]);
		const deadline = Date.now() + 15_000;
		while (Date.now() < deadline) {
			if (await keeperReady(target, root, pid)) return;
			await delay(100);
		}
		throw new TargetError("WSL background keeper did not become ready", "wsl_keepalive", true);
	}
	const starts = new Map<
		string,
		Promise<{
			token: string;
			persistent: boolean;
			warning?: string;
			version?: string;
			installedVersion?: string;
		}>
	>();
	async function start(target: WslTarget) {
		await validate(target);
		const root = await home(target);
		if (
			(await run(target, ["sh", "-c", 'test -x "$1/current/bin/argon" && echo yes || echo no', "sh", root])) !== "yes"
		)
			throw new TargetError("Remote Argon runtime is missing", "runtime_missing", true);
		const report = JSON.parse(await run(target, [`${root}/current/bin/argon`, "start", "--home", root]));
		if (
			report.ok !== true ||
			typeof report.token !== "string" ||
			!report.token ||
			!Number.isInteger(report.pid) ||
			!Number.isInteger(report.protocolVersion) ||
			!Number.isInteger(report.minProtocolVersion)
		)
			throw new TargetError("Invalid WSL start response", "other", true);
		if (
			report.minProtocolVersion < 1 ||
			report.protocolVersion < report.minProtocolVersion ||
			protocolMismatch(
				{ version: report.protocolVersion, min: report.minProtocolVersion },
				{ version: PROTOCOL_VERSION, min: MIN_PROTOCOL_VERSION },
			)
		)
			throw new TargetError(
				`${report.protocolVersion > PROTOCOL_VERSION ? "desktop" : "remote"}: WSL runtime protocol is incompatible`,
				"incompatible",
				true,
			);
		try {
			await keepAlive(target, root, report.pid);
		} catch {
			throw new TargetError("WSL background keeper could not be started", "wsl_keepalive", true);
		}
		return {
			token: report.token as string,
			persistent: true,
			warning: undefined as string | undefined,
			...(typeof report.version === "string" && report.version ? { version: report.version } : {}),
			...(typeof report.installedVersion === "string" && report.installedVersion
				? { installedVersion: report.installedVersion }
				: {}),
		};
	}
	return {
		distributions,
		validate,
		async remoteLog(target: WslTarget, script: string) {
			return (await windows("wsl.exe", [...wslArgs(target, ["sh", "-c", script])])).stdout
				.toString("utf8")
				.slice(0, 262144);
		},
		async users(distro: string) {
			const found = (await distributions()).find((d) => d.name === distro);
			if (found?.version !== 2) throw new Error("WSL 2 distribution required");
			const output = (
				await windows("wsl.exe", ["-d", distro, "--cd", "~", "--exec", "sh", "-c", "id -un; cat /etc/passwd"])
			).stdout.toString("utf8");
			const [defaultUser, ...rows] = output.trim().split(/\r?\n/);
			const users = rows.flatMap((line) => {
				const fields = line.split(":");
				return fields[0] &&
					(fields[0] === defaultUser ||
						fields[2] === "0" ||
						(Number(fields[2]) >= 1000 && !/(nologin|false)$/.test(fields[6] ?? "")))
					? [fields[0]]
					: [];
			});
			return { users: [...new Set(users)], defaultUser: defaultUser ?? "" };
		},
		start(target: WslTarget) {
			const key = JSON.stringify(target);
			const existing = starts.get(key);
			if (existing) return existing;
			const lease = spawn("wsl.exe", wslArgs(target, ["cat"]), { env, stdio: "pipe", windowsHide: true });
			lease.on("error", () => {});
			lease.stdin.on("error", () => {});
			lease.stderr.resume();
			lease.stdout.resume();
			const pending = start(target).finally(() => {
				lease.stdin.end();
				if (starts.get(key) === pending) starts.delete(key);
			});
			starts.set(key, pending);
			return pending;
		},
		bridge: (target: WslTarget) => ({
			command: "wsl.exe",
			args: wslArgs(target, [".argon/current/bin/argon", "bridge", "--home", ".argon"]),
			env,
		}),
	};
}
