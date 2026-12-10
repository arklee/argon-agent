import { execFile, spawn } from "node:child_process";
import { chmod, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
	type CreateSshHostInput,
	type DesktopSshHost,
	MIN_PROTOCOL_VERSION,
	type ParsedSshHostPreview,
	PROTOCOL_VERSION,
	protocolMismatch,
	type SshTarget,
} from "@argon/shared";
import { TargetError } from "../../backend/src/remote/gateway.ts";
import {
	type AskpassSessionMeta,
	type AskpassSessionOutcome,
	controlSocketPath,
	type SshAskpassServer,
} from "./ssh-askpass.ts";
import {
	ensureIdentityFileInConfig,
	parseSshSpec,
	previewSshHost,
	SshSpecError,
	upsertSshHostConfig,
} from "./ssh-config.ts";
import type { SshSecretStore } from "./ssh-secrets.ts";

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

function classifyNetworkReason(stderr: string): string {
	if (/Could not resolve hostname/i.test(stderr)) return "SSH host could not be resolved";
	if (/Connection refused/i.test(stderr)) return "SSH connection refused";
	if (/timed out/i.test(stderr)) return "SSH connection timed out";
	if (/No route|Network is unreachable/i.test(stderr)) return "SSH network is unreachable";
	if (/Connection reset|Broken pipe|Connection closed|kex_exchange_identification/i.test(stderr))
		return "SSH connection closed by remote host";
	return "SSH could not connect to host";
}

/** Fixed messages deliberately never copy banners, credentials or raw CLI error text to UI/logs. */
export function classifySshFailure(
	code: number | null,
	stderr: string,
	report?: { ok?: unknown; code?: unknown },
	outcome?: Partial<AskpassSessionOutcome>,
): TargetError {
	if (outcome?.canceled) {
		return new TargetError("SSH authentication canceled", "auth_canceled", true);
	}
	if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Offending .* key/i.test(stderr)) {
		return new TargetError("SSH remote host key has changed", "host_key_changed", true);
	}
	if (/Host key verification failed|No .* host key is known/i.test(stderr)) {
		return new TargetError("SSH host key verification failed", "host_key", true);
	}
	if (code === 255 && /Permission denied|Authentication failed|Too many authentication failures/i.test(stderr)) {
		return new TargetError("SSH authentication failed", "auth", true);
	}
	if (
		code === 255 ||
		/Could not resolve hostname|Connection refused|Connection reset|timed out|No route|Network is unreachable|kex_exchange_identification/i.test(
			stderr,
		)
	) {
		return new TargetError(classifyNetworkReason(stderr), "network", false);
	}
	if (
		code === 127 ||
		/(?:\.argon\/current\/bin\/argon.*(?:not found|No such file)|(?:not found|No such file).*\.argon\/current\/bin\/argon)/i.test(
			stderr,
		)
	) {
		return new TargetError("Remote Argon runtime is missing", "runtime_missing", true);
	}
	if (code === 4 && report?.ok === false && report.code === "unsupported") {
		return new TargetError("Remote runtime is unsupported", "unsupported", true);
	}
	if (code === 3) return new TargetError("Remote service is unreachable", "unreachable", false);
	if (code === 6) return new TargetError("Remote service startup timed out", "start_timeout", false);
	return new TargetError("Remote Argon service failed to start", "service_failed", false);
}

function shortWarning(warning: string, token: string): string {
	const safe = warning.replaceAll(token, "[redacted]").split(/[\r\n]|token\s*[:=]|[A-Za-z0-9_+/=-]{32,}/i)[0] ?? "";
	return Buffer.from(safe).subarray(0, 120).toString("utf8").replace(/$/, "").trim();
}

export function sshConfigPath(packaged: boolean, env: NodeJS.ProcessEnv): string {
	return (!packaged ? env.ARGON_SSH_CONFIG : undefined) ?? join(homedir(), ".ssh/config");
}

export function sshArguments(packaged: boolean, env: NodeJS.ProcessEnv, controlPath?: string): string[] {
	const config = !packaged ? env.ARGON_SSH_CONFIG : undefined;
	if (!controlPath) {
		return [...(config ? ["-F", config] : []), ...sshOptions];
	}
	return [
		...(config ? ["-F", config] : []),
		"-T",
		"-oBatchMode=no",
		"-oStrictHostKeyChecking=ask",
		"-oNumberOfPasswordPrompts=1",
		"-oClearAllForwardings=yes",
		"-oControlMaster=auto",
		`-oControlPath=${controlPath}`,
		"-oControlPersist=600",
		"-oConnectTimeout=15",
		"-oServerAliveInterval=15",
		"-oServerAliveCountMax=3",
		"-oForwardAgent=no",
		"-oPermitLocalCommand=no",
	];
}

const INSTALL_KEY_SCRIPT = `umask 077 && mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" && key=$(cat) && touch "$HOME/.ssh/authorized_keys" && chmod 600 "$HOME/.ssh/authorized_keys" && if ! grep -qxF "$key" "$HOME/.ssh/authorized_keys" 2>/dev/null; then if [ -s "$HOME/.ssh/authorized_keys" ] && [ -n "$(tail -c 1 "$HOME/.ssh/authorized_keys" 2>/dev/null)" ]; then printf '\\n' >> "$HOME/.ssh/authorized_keys"; fi; printf '%s\\n' "$key" >> "$HOME/.ssh/authorized_keys"; fi`;

export interface SshClientOptions {
	askpass?: SshAskpassServer;
	secrets?: SshSecretStore;
	onKeyInstallFallback?: (alias: string, canSavePassword: boolean) => Promise<boolean>;
}

export function createSsh(packaged: boolean, env: NodeJS.ProcessEnv, options: SshClientOptions = {}) {
	const configFile = sshConfigPath(packaged, env);
	const explicitConfig = !packaged ? env.ARGON_SSH_CONFIG : undefined;
	const batchArgs = sshArguments(packaged, env);

	const controlPaths = new Map<string, Set<string>>();

	async function runLocalConfig(alias: string): Promise<string> {
		if (!alias || alias.startsWith("-")) throw new TargetError("Invalid SSH alias", "other", true);
		return new Promise((resolve, reject) => {
			execFile(
				"ssh",
				[...batchArgs, "-G", alias],
				{ env, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: 1024 * 1024 },
				(error, stdout, stderr) => {
					if (!error) {
						resolve(stdout);
						return;
					}
					reject(classifySshFailure(typeof error.code === "number" ? error.code : null, stderr));
				},
			);
		});
	}

	async function resolveConfig(alias: string) {
		const config = await runLocalConfig(alias);
		const target = parseSshTarget(config);
		const values = (key: string) =>
			config.split(/\r?\n/).flatMap((line) => (line.startsWith(`${key} `) ? [line.slice(key.length + 1)] : []));
		const proxyJump = values("proxyjump")[0];
		const proxyCommand = values("proxycommand")[0];
		return {
			target,
			proxyJump,
			proxyCommand,
			hostKeyAlias: values("hostkeyalias")[0],
			identityFiles: values("identityfile"),
		};
	}

	async function prepare(alias: string) {
		const { target, proxyJump, proxyCommand, hostKeyAlias } = await resolveConfig(alias);
		const direct = [proxyJump, proxyCommand].every((value) => !value || value.toLowerCase() === "none");
		const controlPath = options.askpass
			? controlSocketPath(
					options.askpass.runtimeDir,
					alias,
					explicitConfig,
					JSON.stringify([target, proxyJump, proxyCommand, hostKeyAlias]),
				)
			: undefined;
		if (controlPath) {
			let paths = controlPaths.get(alias);
			if (!paths) {
				paths = new Set();
				controlPaths.set(alias, paths);
			}
			paths.add(controlPath);
		}
		const args = sshArguments(packaged, env, controlPath);
		if (controlPath) {
			args.push(`-oHostName=${target.hostname}`, `-oUser=${target.user}`, `-oPort=${target.port}`);
			if (direct) args.push("-oProxyCommand=none");
		}
		return { target, args, passwordPrompt: direct ? `${target.user}@${target.hostname}'s password:` : undefined };
	}

	async function ensureDedicatedKeyPair(): Promise<{ privateKeyPath: string; publicKey: string }> {
		const sshDir = explicitConfig ? dirname(explicitConfig) : join(homedir(), ".ssh");
		await mkdir(sshDir, { recursive: true, mode: 0o700 });
		const privateKeyPath = join(sshDir, "argon_ed25519");
		const publicKeyPath = `${privateKeyPath}.pub`;
		let exists = false;
		try {
			await stat(privateKeyPath);
			await stat(publicKeyPath);
			exists = true;
		} catch {}
		if (!exists) {
			await new Promise<void>((resolveKey, rejectKey) => {
				execFile(
					"ssh-keygen",
					["-t", "ed25519", "-N", "", "-f", privateKeyPath, "-C", "argon-desktop"],
					{ env, timeout: 15_000 },
					(error) => (error ? rejectKey(error) : resolveKey()),
				);
			});
			await chmod(privateKeyPath, 0o600);
		}
		const publicKey = (await readFile(publicKeyPath, "utf8")).trim();
		if (!publicKey.startsWith("ssh-ed25519 ") || /[\r\n]/.test(publicKey)) {
			throw new Error("Invalid generated SSH public key");
		}
		return { privateKeyPath, publicKey };
	}

	async function deployPublicKey(alias: string, args: string[]): Promise<boolean> {
		try {
			const { privateKeyPath, publicKey } = await ensureDedicatedKeyPair();
			const child = spawn("ssh", [...args, alias, `'sh' '-c' '${INSTALL_KEY_SCRIPT.replaceAll("'", "'\\''")}'`], {
				env,
				stdio: "pipe",
				windowsHide: true,
			});
			const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
			timer.unref();
			const closed = new Promise<number | null>((res, rej) => {
				child.once("error", rej);
				child.once("close", res);
			});
			const [exitRes, pipeRes] = await Promise.allSettled([
				closed,
				pipeline(Readable.from([`${publicKey}\n`]), child.stdin),
			]);
			clearTimeout(timer);
			if (exitRes.status !== "fulfilled" || exitRes.value !== 0 || pipeRes.status === "rejected") {
				return false;
			}
			await ensureIdentityFileInConfig(configFile, alias, privateKeyPath, async (a) => {
				parseSshTarget(await runLocalConfig(a));
			});
			// Verify non-interactive key login without multiplexing.
			const verified = await new Promise<boolean>((res) => {
				execFile(
					"ssh",
					[
						...(explicitConfig ? ["-F", explicitConfig] : []),
						"-T",
						"-oBatchMode=yes",
						"-oControlMaster=no",
						"-oControlPath=none",
						"-oConnectTimeout=10",
						alias,
						"true",
					],
					{ env, timeout: 15_000, killSignal: "SIGKILL" },
					(error) => res(!error),
				);
			});
			return verified;
		} catch {
			return false;
		}
	}

	async function handleOutcome(
		meta: AskpassSessionMeta | undefined,
		outcome: AskpassSessionOutcome | undefined,
		code: number | null,
		stderr: string,
		args: string[],
	): Promise<void> {
		if (!meta || !outcome) return;
		const transientPassword = outcome.transientPassword;
		outcome.transientPassword = undefined;
		const passwordToSave = outcome.passwordToSave;
		outcome.passwordToSave = undefined;
		if (code === 255 && outcome.usedStoredPassword && /Permission denied|Authentication failed/i.test(stderr)) {
			await options.secrets?.markRejected(meta.connectionId);
			return;
		}
		// Any exit code other than 255/null means SSH authentication succeeded (even 127 when runtime is not installed yet).
		if (code === null || code === 255) return;
		if (passwordToSave && meta.connectionId) {
			await options.secrets?.savePassword(meta.connectionId, passwordToSave);
		}
		if (outcome.installKeyRequested) {
			const ok = await deployPublicKey(meta.alias, args);
			if (!ok) {
				const canSave = !!(transientPassword && meta.connectionId && options.secrets?.canSave());
				const approved = await options.onKeyInstallFallback?.(meta.alias, canSave);
				if (approved && canSave && transientPassword) {
					await options.secrets?.savePassword(meta.connectionId, transientPassword);
				}
			}
		}
	}

	async function runInteractive(
		alias: string,
		args: string[],
		remoteArgs: string[],
		meta?: AskpassSessionMeta,
		timeoutMs = 60_000,
	): Promise<{ code: number | null; stdout: string; stderr: string; outcome?: AskpassSessionOutcome }> {
		if (!alias || alias.startsWith("-")) throw new TargetError("Invalid SSH alias", "other", true);
		let timer: NodeJS.Timeout | undefined;
		let timedOut = false;
		let child: ReturnType<typeof spawn> | undefined;

		const startTimer = () => {
			clearTimeout(timer);
			timer = setTimeout(() => {
				timedOut = true;
				child?.kill("SIGKILL");
			}, timeoutMs);
		};
		const pauseTimer = () => {
			clearTimeout(timer);
			timer = undefined;
		};

		const session =
			options.askpass && meta
				? options.askpass.createSession(
						{
							...meta,
							onPauseTimeout: pauseTimer,
							onResumeTimeout: startTimer,
						},
						env,
					)
				: undefined;

		try {
			child = spawn("ssh", [...args, alias, ...remoteArgs], {
				env: session ? session.env : env,
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
			startTimer();
			let stdout = "";
			let stderr = "";
			child.stdout?.on("data", (chunk: Buffer) => {
				stdout += chunk.toString("utf8");
				if (stdout.length + stderr.length > 1024 * 1024) child?.kill("SIGKILL");
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				stderr += chunk.toString("utf8");
				if (stdout.length + stderr.length > 1024 * 1024) child?.kill("SIGKILL");
			});
			const code = await new Promise<number | null>((res, rej) => {
				child!.once("error", () => rej(new TargetError("Could not launch SSH", "other", false)));
				child!.once("close", res);
			});
			if (timedOut) {
				throw new TargetError("SSH connection timed out", "network", false);
			}
			await handleOutcome(meta, session?.outcome, code, stderr, args);
			return { code, stdout, stderr, outcome: session?.outcome };
		} finally {
			pauseTimer();
			session?.dispose();
		}
	}

	return {
		configFile,
		prepare,
		hosts: () => readSshHosts(configFile, dirname(configFile)),
		previewCommand: (
			spec: string,
			customAlias?: string,
			existingConnectionAliases?: ReadonlySet<string>,
		): Promise<ParsedSshHostPreview> => previewSshHost(configFile, spec, customAlias, existingConnectionAliases),
		async createHost(input: CreateSshHostInput): Promise<string> {
			const parsed = parseSshSpec(input.spec, input.alias);
			await upsertSshHostConfig(configFile, parsed, {
				overwriteExisting: input.overwriteExisting,
				validate: async (alias) => {
					const { target, proxyJump, identityFiles } = await resolveConfig(alias);
					if (
						target.hostname.toLowerCase() !== parsed.hostname.toLowerCase() ||
						(parsed.user !== undefined && target.user !== parsed.user) ||
						(parsed.port !== undefined && target.port !== parsed.port) ||
						(parsed.proxyJump !== undefined && proxyJump !== parsed.proxyJump) ||
						(parsed.identityFile !== undefined && !identityFiles.includes(parsed.identityFile))
					) {
						throw new SshSpecError("The existing SSH configuration takes precedence over the requested host settings");
					}
				},
			});
			return parsed.alias;
		},
		target: async (alias: string) => parseSshTarget(await runLocalConfig(alias)),
		async start(alias: string, meta?: AskpassSessionMeta, prepared?: Awaited<ReturnType<typeof prepare>>) {
			const config = prepared ?? (options.askpass ? await prepare(alias) : undefined);
			const effectiveMeta: AskpassSessionMeta = {
				...meta,
				connectionId: meta?.connectionId ?? "",
				alias,
				passwordPrompt: config?.passwordPrompt,
			};
			const { code, stdout, stderr, outcome } = await runInteractive(
				alias,
				config?.args ?? batchArgs,
				[".argon/current/bin/argon", "start"],
				effectiveMeta,
			);
			if (code !== 0) {
				let report: { ok?: unknown; code?: unknown } | undefined;
				try {
					report = JSON.parse(stdout);
				} catch {}
				throw classifySshFailure(code, stderr, report, outcome);
			}
			let report: Record<string, unknown>;
			try {
				report = JSON.parse(stdout);
			} catch {
				throw new TargetError("Invalid remote start response", "service_failed", false);
			}
			if (
				report?.ok !== true ||
				typeof report.token !== "string" ||
				!report.token ||
				!Number.isInteger(report.protocolVersion) ||
				!Number.isInteger(report.minProtocolVersion) ||
				typeof report.persistent !== "boolean"
			)
				throw new TargetError("Invalid remote start response", "service_failed", false);
			const version = report.protocolVersion as number,
				min = report.minProtocolVersion as number;
			if (
				min < 1 ||
				version < min ||
				protocolMismatch({ version, min }, { version: PROTOCOL_VERSION, min: MIN_PROTOCOL_VERSION })
			)
				throw new TargetError(
					`${version > PROTOCOL_VERSION ? "desktop" : "remote"}: Remote protocol ${min}–${version}; desktop ${MIN_PROTOCOL_VERSION}–${PROTOCOL_VERSION}`,
					"incompatible",
					true,
				);
			return {
				token: report.token,
				persistent: report.persistent,
				...(typeof report.version === "string" && report.version ? { version: report.version } : {}),
				...(typeof report.installedVersion === "string" && report.installedVersion
					? { installedVersion: report.installedVersion }
					: {}),
				...(typeof report.warning === "string" ? { warning: shortWarning(report.warning, report.token) } : {}),
			};
		},
		async remoteLog(alias: string, connectionId: string, script: string) {
			const prepared = options.askpass ? await prepare(alias) : undefined;
			const result = await runInteractive(alias, prepared?.args ?? batchArgs, ["sh", "-c", script], {
				connectionId,
				alias,
			});
			if (result.code !== 0) throw classifySshFailure(result.code, result.stderr, undefined, result.outcome);
			return result.stdout.slice(0, 262144);
		},
		bridge: (alias: string, prepared?: Awaited<ReturnType<typeof prepare>>) => ({
			command: "ssh",
			args: [...(prepared?.args ?? batchArgs), alias, ".argon/current/bin/argon", "bridge"],
			env,
		}),
		async closeMaster(alias: string): Promise<void> {
			const paths = controlPaths.get(alias);
			if (!paths) return;
			controlPaths.delete(alias);
			await Promise.all(
				[...paths].map(
					(controlPath) =>
						new Promise<void>((res) => {
							execFile(
								"ssh",
								[
									...(explicitConfig ? ["-F", explicitConfig] : []),
									"-O",
									"exit",
									`-oControlPath=${controlPath}`,
									alias,
								],
								{ env, timeout: 5000 },
								() => res(),
							);
						}),
				),
			);
		},
	};
}
