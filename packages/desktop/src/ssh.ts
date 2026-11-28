import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse, resolve } from "node:path";
import {
	type DesktopSshHost,
	MIN_PROTOCOL_VERSION,
	PROTOCOL_VERSION,
	protocolMismatch,
	type SshTarget,
} from "@argon/shared";
import { TargetError } from "../../backend/src/remote/gateway.ts";

export const sshOptions = [
	"-T",
	"-oBatchMode=yes",
	"-oClearAllForwardings=yes",
	"-oControlMaster=no",
	"-oControlPath=none",
	"-oConnectTimeout=15",
	"-oServerAliveInterval=15",
	"-oServerAliveCountMax=3",
	"-oForwardAgent=no",
	"-oPermitLocalCommand=no",
];

function words(line: string): string[] {
	const result: string[] = [];
	let word = "",
		quote = "",
		escaped = false;
	for (const char of line) {
		if (escaped) {
			word += char;
			escaped = false;
		} else if (char === "\\") escaped = true;
		else if (quote) {
			if (char === quote) quote = "";
			else word += char;
		} else if (char === '"' || char === "'") quote = char;
		else if (char === "#") break;
		else if (/\s|=/.test(char)) {
			if (word) result.push(word);
			word = "";
		} else word += char;
	}
	if (word) result.push(word);
	return result;
}

async function expand(pattern: string, sshDirectory: string): Promise<string[]> {
	const absolute = isAbsolute(pattern)
		? pattern
		: resolve(sshDirectory, pattern.startsWith("~/") ? join("..", pattern.slice(2)) : pattern);
	let paths = [parse(absolute).root];
	for (const part of absolute.slice(parse(absolute).root.length).split("/")) {
		const next: string[] = [];
		for (const parent of paths) {
			if (!/[*?[]/.test(part)) {
				next.push(join(parent, part));
				continue;
			}
			const regex = new RegExp(
				`^${part
					.replace(/[.+^${}()|\\]/g, "\\$&")
					.replaceAll("*", ".*")
					.replaceAll("?", ".")}$`,
			);
			try {
				for (const name of (await readdir(parent)).sort()) if (regex.test(name)) next.push(join(parent, name));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
		paths = next;
	}
	return paths;
}

/** Text-only discovery: never evaluates Match/exec or invokes ssh. Includes behave as textual insertion. */
export async function readSshHosts(file: string, sshDirectory = join(homedir(), ".ssh")): Promise<DesktopSshHost[]> {
	const hosts = new Map<string, DesktopSshHost>();
	let current: DesktopSshHost[] = [],
		inMatch = false;
	async function read(path: string, depth: number): Promise<void> {
		if (depth > 5) return;
		let text: string;
		try {
			text = await readFile(path, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		for (const line of text.split(/\r?\n/)) {
			const [raw, ...values] = words(line),
				key = raw?.toLowerCase();
			if (key === "host") {
				inMatch = false;
				current = values
					.filter((name) => !/[*?!]/.test(name) && !name.startsWith("-"))
					.map((alias) => {
						let host = hosts.get(alias);
						if (!host) {
							host = { alias, added: false };
							hosts.set(alias, host);
						}
						return host;
					});
			} else if (key === "match") {
				inMatch = true;
				current = [];
			} else if (inMatch) continue;
			else if (key === "include") {
				for (const pattern of values)
					for (const included of await expand(pattern, sshDirectory)) await read(included, depth + 1);
			} else
				for (const host of current) {
					if (key === "hostname" && !host.hostname) host.hostname = values[0];
					if (key === "user" && !host.user) host.user = values[0];
					if (key === "port" && !host.port && /^\d+$/.test(values[0] ?? "")) host.port = Number(values[0]);
				}
		}
	}
	await read(file, 0);
	return [...hosts.values()];
}

export function parseSshTarget(output: string): SshTarget {
	const fields = new Map(
		output.split(/\r?\n/).map((line) => {
			const [key, ...value] = line.trim().split(/\s+/);
			return [key?.toLowerCase(), value.join(" ")];
		}),
	);
	const hostname = fields.get("hostname"),
		user = fields.get("user"),
		port = Number(fields.get("port"));
	if (!hostname || !user || !Number.isInteger(port) || port < 1 || port > 65535)
		throw new TargetError("Invalid SSH target configuration", "other", true);
	return { hostname, user, port };
}
export function sameTarget(a: SshTarget, b: SshTarget): boolean {
	return a.hostname === b.hostname && a.user === b.user && a.port === b.port;
}
export function targetDetail(target: SshTarget): string {
	return `${target.user}@${target.hostname}${target.port === 22 ? "" : `:${target.port}`}`;
}

/** Fixed messages deliberately never copy banners, credentials or CLI error text to UI/logs. */
export function classifySshFailure(
	code: number | null,
	stderr: string,
	report?: { ok?: unknown; code?: unknown },
): TargetError {
	if (
		/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No .* host key is known|Offending .* key/i.test(
			stderr,
		)
	)
		return new TargetError("SSH host key verification failed", "host_key", true);
	if (code === 255 && /Permission denied/i.test(stderr))
		return new TargetError("SSH authentication failed", "auth", true);
	if (/Could not resolve hostname|Connection refused|timed out|No route|Network is unreachable/i.test(stderr))
		return new TargetError("SSH network connection failed", "network", false);
	if (
		code === 127 ||
		/(?:\.argon\/current\/bin\/argon.*not found|not found.*\.argon\/current\/bin\/argon)/i.test(stderr)
	)
		return new TargetError("Remote Argon runtime is missing", "runtime_missing", true);
	if (code === 4 && report?.ok === false && report.code === "unsupported")
		return new TargetError("Remote runtime is unsupported", "unsupported", true);
	if (code === 3) return new TargetError("Remote service is unreachable", "unreachable", false);
	return new TargetError(code === 6 ? "Remote start timed out" : "SSH command failed", "other", false);
}

function shortWarning(warning: string, token: string): string {
	const safe = warning.replaceAll(token, "[redacted]").split(/[\r\n]|token\s*[:=]|[A-Za-z0-9_+/=-]{32,}/i)[0] ?? "";
	return Buffer.from(safe).subarray(0, 120).toString("utf8").replace(/�$/, "").trim();
}

export function sshArguments(packaged: boolean, env: NodeJS.ProcessEnv): string[] {
	const config = !packaged ? env.ARGON_SSH_CONFIG : undefined;
	return [...(config ? ["-F", config] : []), ...sshOptions];
}

export function createSsh(packaged: boolean, env: NodeJS.ProcessEnv) {
	const config = !packaged ? env.ARGON_SSH_CONFIG : undefined;
	const args = sshArguments(packaged, env);
	async function run(alias: string, command: string[]): Promise<string> {
		if (!alias || alias.startsWith("-")) throw new TargetError("Invalid SSH alias", "other", true);
		return new Promise((resolve, reject) => {
			execFile(
				"ssh",
				[...args, ...command, alias, ...(command.length ? [] : [".argon/current/bin/argon", "start"])],
				{ env, timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
				(error, stdout, stderr) => {
					if (!error) {
						resolve(stdout);
						return;
					}
					let report: { ok?: unknown; code?: unknown } | undefined;
					try {
						report = JSON.parse(stdout);
					} catch {}
					reject(classifySshFailure(typeof error.code === "number" ? error.code : null, stderr, report));
				},
			);
		});
	}
	return {
		hosts: () => readSshHosts(config ?? join(homedir(), ".ssh/config")),
		target: async (alias: string) => parseSshTarget(await run(alias, ["-G"])),
		async start(alias: string) {
			let report: Record<string, unknown>;
			try {
				report = JSON.parse(await run(alias, []));
			} catch (error) {
				if (error instanceof TargetError) throw error;
				throw new TargetError("Invalid remote start response", "other", false);
			}
			if (
				report?.ok !== true ||
				typeof report.token !== "string" ||
				!report.token ||
				!Number.isInteger(report.protocolVersion) ||
				!Number.isInteger(report.minProtocolVersion) ||
				typeof report.persistent !== "boolean"
			)
				throw new TargetError("Invalid remote start response", "other", false);
			const version = report.protocolVersion as number,
				min = report.minProtocolVersion as number;
			if (
				min < 1 ||
				version < min ||
				protocolMismatch({ version, min }, { version: PROTOCOL_VERSION, min: MIN_PROTOCOL_VERSION })
			)
				throw new TargetError(
					`Remote protocol ${min}–${version}; desktop ${MIN_PROTOCOL_VERSION}–${PROTOCOL_VERSION}`,
					"unsupported",
					true,
				);
			return {
				token: report.token,
				persistent: report.persistent,
				...(typeof report.warning === "string" ? { warning: shortWarning(report.warning, report.token) } : {}),
			};
		},
		bridge: (alias: string) => ({ command: "ssh", args: [...args, alias, ".argon/current/bin/argon", "bridge"], env }),
	};
}
