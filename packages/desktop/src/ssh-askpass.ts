import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { DesktopSshPrompt, DesktopSshPromptReply } from "@argon/shared";
import type { SshSecretStore } from "./ssh-secrets.ts";

export interface ClassifiedAskpassPrompt {
	kind: "host_key" | "password" | "passphrase" | "otp";
	fingerprint?: string;
	keyType?: string;
}

export function classifyAskpassPrompt(prompt: string, hint = ""): ClassifiedAskpassPrompt {
	if (
		hint === "confirm" ||
		/Are you sure you want to continue connecting|authenticity of host .* can't be established/i.test(prompt)
	) {
		const keyType = prompt.match(/\b(ED25519|ECDSA|RSA|DSA)\s+key\s+fingerprint/i)?.[1]?.toUpperCase();
		const fingerprint = prompt.match(/\b(SHA256:[A-Za-z0-9+/=]+|MD5:(?:[0-9a-f]{2}:){15}[0-9a-f]{2})/i)?.[1];
		return {
			kind: "host_key",
			...(keyType ? { keyType } : {}),
			...(fingerprint ? { fingerprint } : {}),
		};
	}
	if (/Enter passphrase for key/i.test(prompt)) {
		return { kind: "passphrase" };
	}
	if (/\b(verification code|one-time|otp|authenticator|token code|security key|two-factor|2fa)\b/i.test(prompt)) {
		return { kind: "otp" };
	}
	return { kind: "password" };
}

/**
 * Selects a private runtime directory short enough that `<dir>/c-<12hex>.<16random>` stays well
 * within macOS's 104-byte `sockaddr_un.sun_path` limit.
 */
export async function ensurePrivateSshDir(env: NodeJS.ProcessEnv = process.env): Promise<string> {
	const uid = process.getuid?.() ?? 0;
	const candidates: string[] = [];
	if (env.XDG_RUNTIME_DIR && isAbsolute(env.XDG_RUNTIME_DIR)) {
		try {
			const info = await lstat(env.XDG_RUNTIME_DIR);
			if (info.isDirectory() && !info.isSymbolicLink() && info.uid === uid) {
				candidates.push(join(env.XDG_RUNTIME_DIR, "ag-ssh"));
			}
		} catch {}
	}
	candidates.push(join(tmpdir(), `ag-${uid}`), `/tmp/ag-${uid}`);

	for (const dir of candidates) {
		// Need room for `/c-123456789abc.` + 16-char OpenSSH suffix (< 100 bytes total).
		if (Buffer.byteLength(dir) > 66) continue;
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const info = await lstat(dir);
		if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid) continue;
		if ((info.mode & 0o777) !== 0o700) {
			await chmod(dir, 0o700);
		}
		return dir;
	}
	throw new Error("Could not create a short private SSH runtime directory");
}

export function controlSocketPath(
	runtimeDir: string,
	alias: string,
	configPath?: string,
	destination?: string,
): string {
	const hash = createHash("sha256")
		.update(`${configPath ?? ""}\0${alias}\0${destination ?? ""}`)
		.digest("hex")
		.slice(0, 12);
	return join(runtimeDir, `c-${hash}`);
}

export interface AskpassSessionMeta {
	connectionId: string;
	alias: string;
	target?: string;
	canInstallKey?: boolean;
	/** Exact OpenSSH password prompt for a direct connection. Proxy prompts are handled manually. */
	passwordPrompt?: string;
	/** Suppress automatic stored-password login (e.g. before identity changes are confirmed). */
	allowStoredPassword?: boolean;
	onPauseTimeout?: () => void;
	onResumeTimeout?: () => void;
}

export interface AskpassSessionOutcome {
	canceled: boolean;
	usedStoredPassword: boolean;
	installKeyRequested: boolean;
	passwordToSave?: string;
	transientPassword?: string;
}

export interface AskpassSessionHandle {
	env: NodeJS.ProcessEnv;
	outcome: AskpassSessionOutcome;
	dispose(): void;
}

interface ActiveSession extends AskpassSessionMeta {
	token: string;
	outcome: AskpassSessionOutcome;
	autoTriedOnce: boolean;
}

interface PendingPromptEntry {
	prompt: DesktopSshPrompt;
	session: ActiveSession;
	resolve: (reply: DesktopSshPromptReply) => void;
	timer: NodeJS.Timeout;
}

export async function createSshAskpassServer(options: {
	askpassEntry: string;
	execPath?: string;
	/** Optional Node `--import` loader for unbundled dev/test runs (e.g. `"tsx"`). */
	nodeImport?: string;
	env?: NodeJS.ProcessEnv;
	secrets?: SshSecretStore;
	emit?: (prompt: DesktopSshPrompt | undefined) => void;
}) {
	const runtimeDir = await ensurePrivateSshDir(options.env);
	const socketPath = join(runtimeDir, "askpass.sock");
	const scriptPath = join(runtimeDir, "askpass.sh");
	const scriptTemp = `${scriptPath}.${randomUUID()}.tmp`;
	const scriptBody = [
		"#!/bin/sh",
		'if [ -n "$ARGON_ASKPASS_IMPORT" ]; then',
		'  ELECTRON_RUN_AS_NODE=1 exec "$ARGON_ELECTRON_EXEC" --import "$ARGON_ASKPASS_IMPORT" "$ARGON_ASKPASS_ENTRY" "$@"',
		"fi",
		'ELECTRON_RUN_AS_NODE=1 exec "$ARGON_ELECTRON_EXEC" "$ARGON_ASKPASS_ENTRY" "$@"',
		"",
	].join("\n");
	await writeFile(scriptTemp, scriptBody, { mode: 0o700, flag: "wx" });
	await chmod(scriptTemp, 0o700);
	await rename(scriptTemp, scriptPath);
	await rm(socketPath, { force: true });

	const sessions = new Map<string, ActiveSession>();
	const queue: PendingPromptEntry[] = [];
	let current: PendingPromptEntry | undefined;

	function publishCurrent(): void {
		options.emit?.(current?.prompt);
	}

	function advanceQueue(): void {
		if (current || queue.length === 0) {
			publishCurrent();
			return;
		}
		current = queue.shift();
		publishCurrent();
	}

	function enqueuePrompt(
		session: ActiveSession,
		rawPrompt: string,
		hint: string,
		destinationPassword: boolean,
	): Promise<DesktopSshPromptReply> {
		const classified = classifyAskpassPrompt(rawPrompt, hint);
		const id = randomUUID();
		const prompt: DesktopSshPrompt =
			classified.kind === "host_key"
				? {
						id,
						connectionId: session.connectionId,
						kind: "host_key",
						alias: session.alias,
						...(session.target ? { target: session.target } : {}),
						prompt: rawPrompt.trim(),
						...(classified.fingerprint ? { fingerprint: classified.fingerprint } : {}),
						...(classified.keyType ? { keyType: classified.keyType } : {}),
					}
				: {
						id,
						connectionId: session.connectionId,
						kind: classified.kind,
						alias: session.alias,
						...(session.target ? { target: session.target } : {}),
						prompt: rawPrompt.trim(),
						...(classified.kind === "password"
							? {
									canInstallKey: destinationPassword && session.canInstallKey !== false,
									canSavePassword: destinationPassword && options.secrets?.canSave() === true,
								}
							: {}),
					};

		session.onPauseTimeout?.();
		return new Promise<DesktopSshPromptReply>((resolve) => {
			const finish = (reply: DesktopSshPromptReply) => {
				clearTimeout(entry.timer);
				session.onResumeTimeout?.();
				if (current === entry) {
					current = undefined;
					advanceQueue();
				} else {
					const idx = queue.indexOf(entry);
					if (idx >= 0) queue.splice(idx, 1);
				}
				resolve(reply);
			};
			const entry: PendingPromptEntry = {
				prompt,
				session,
				resolve: finish,
				timer: setTimeout(() => finish({ accept: false }), 5 * 60_000),
			};
			entry.timer.unref();
			queue.push(entry);
			advanceQueue();
		});
	}

	function findSession(suppliedToken: string): ActiveSession | undefined {
		const suppliedBuf = Buffer.from(suppliedToken);
		for (const [token, session] of sessions) {
			const expectedBuf = Buffer.from(token);
			if (suppliedBuf.length === expectedBuf.length && timingSafeEqual(suppliedBuf, expectedBuf)) {
				return session;
			}
		}
		return undefined;
	}

	function handleConnection(socket: Socket): void {
		let buffer = "";
		let handled = false;
		const timer = setTimeout(() => socket.destroy(), 10_000);
		timer.unref();

		const respond = (payload: { accept: boolean; secret?: string }) => {
			if (socket.destroyed) return;
			socket.end(`${JSON.stringify(payload)}\n`);
		};

		socket.on("data", (chunk) => {
			if (handled) return;
			buffer += chunk.toString("utf8");
			if (buffer.length > 16 * 1024) {
				socket.destroy();
				return;
			}
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			handled = true;
			clearTimeout(timer);

			let parsed: { token?: unknown; prompt?: unknown; hint?: unknown };
			try {
				parsed = JSON.parse(buffer.slice(0, newline));
			} catch {
				respond({ accept: false });
				return;
			}
			if (typeof parsed.token !== "string" || typeof parsed.prompt !== "string") {
				respond({ accept: false });
				return;
			}
			const session = findSession(parsed.token);
			if (!session) {
				respond({ accept: false });
				return;
			}

			const hint = typeof parsed.hint === "string" ? parsed.hint : "";
			const classified = classifyAskpassPrompt(parsed.prompt, hint);
			const destinationPassword = classified.kind === "password" && parsed.prompt.trimEnd() === session.passwordPrompt;
			if (
				destinationPassword &&
				session.allowStoredPassword !== false &&
				!session.autoTriedOnce &&
				session.connectionId
			) {
				const stored = options.secrets?.getAutoPassword(session.connectionId);
				if (stored) {
					session.autoTriedOnce = true;
					session.outcome.usedStoredPassword = true;
					respond({ accept: true, secret: stored });
					return;
				}
			}

			void enqueuePrompt(session, parsed.prompt, hint, destinationPassword).then((reply) => {
				if (!reply.accept) {
					session.outcome.canceled = true;
					respond({ accept: false });
					return;
				}
				if (classified.kind === "host_key") {
					respond({ accept: true, secret: "yes" });
					return;
				}
				const secret = reply.secret ?? "";
				if (destinationPassword) {
					if (reply.persistence === "install_key" && session.canInstallKey !== false) {
						session.outcome.installKeyRequested = true;
						session.outcome.transientPassword = secret;
					} else if (reply.persistence === "save_password" && secret) {
						session.outcome.passwordToSave = secret;
					}
				}
				respond({ accept: true, secret });
			});
		});

		socket.on("error", () => {});
	}

	const server: Server = createServer(handleConnection);
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, resolve);
	});
	await chmod(socketPath, 0o600);

	return {
		runtimeDir,
		currentPrompt(): DesktopSshPrompt | undefined {
			return current?.prompt;
		},
		respond(id: string, reply: DesktopSshPromptReply): boolean {
			if (current?.prompt.id === id) {
				current.resolve(reply);
				return true;
			}
			const queued = queue.find((item) => item.prompt.id === id);
			if (queued) {
				queued.resolve(reply);
				return true;
			}
			return false;
		},
		createSession(meta: AskpassSessionMeta, baseEnv: NodeJS.ProcessEnv = process.env): AskpassSessionHandle {
			const token = randomBytes(32).toString("base64url");
			const session: ActiveSession = {
				...meta,
				token,
				outcome: {
					canceled: false,
					usedStoredPassword: false,
					installKeyRequested: false,
				},
				autoTriedOnce: false,
			};
			sessions.set(token, session);
			return {
				outcome: session.outcome,
				env: {
					...baseEnv,
					DISPLAY: baseEnv.DISPLAY || "argon:0",
					SSH_ASKPASS: scriptPath,
					SSH_ASKPASS_REQUIRE: "force",
					ARGON_ASKPASS_SOCKET: socketPath,
					ARGON_ASKPASS_TOKEN: token,
					ARGON_ELECTRON_EXEC: options.execPath ?? process.execPath,
					ARGON_ASKPASS_ENTRY: options.askpassEntry,
					...(options.nodeImport ? { ARGON_ASKPASS_IMPORT: options.nodeImport } : {}),
				},
				dispose() {
					sessions.delete(token);
					if (current?.session === session) {
						current.resolve({ accept: false });
					}
					for (const item of [...queue]) {
						if (item.session === session) item.resolve({ accept: false });
					}
				},
			};
		},
		async close(): Promise<void> {
			if (current) current.resolve({ accept: false });
			for (const item of [...queue]) item.resolve({ accept: false });
			sessions.clear();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await rm(socketPath, { force: true });
			await rm(scriptPath, { force: true });
		},
	};
}

export type SshAskpassServer = Awaited<ReturnType<typeof createSshAskpassServer>>;
