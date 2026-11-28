import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { access, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { deflateRawSync } from "node:zlib";
import { SessionMirror, type SessionState, WebSocketAgentClient } from "@argon/shared";
import WS from "ws";
import { type RunningGateway, startGateway } from "../packages/backend/src/remote/gateway.ts";

const STEP_TIMEOUT = 120_000;
const SHUTDOWN_TIMEOUT = 5_000;
const ARGON_HOME = process.env.ARGON_HOME ?? join(homedir(), ".argon");
const AUTH_PATH = join(ARGON_HOME, "agent", "auth.json");
const modelRef = process.env.ARGON_SMOKE_MODEL ?? "openai/gpt-6-luna";
const slash = modelRef.indexOf("/");
assert(slash > 0 && slash < modelRef.length - 1, `ARGON_SMOKE_MODEL must be provider/id, got "${modelRef}"`);
const MODEL = { provider: modelRef.slice(0, slash), id: modelRef.slice(slash + 1) };
const results: { step: string; result: string; ms: number }[] = [];
const exec = promisify(execFile);
const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

// ws supplies the browser event properties; the only adaptation is the required Origin.
class OriginWebSocket extends WS {
	constructor(url: string | URL) {
		super(url, { origin: "http://acceptance.local" });
	}
}

async function step(
	name: string,
	interrupted: AbortSignal,
	action: (signal: AbortSignal) => Promise<void>,
	informational = false,
) {
	const start = performance.now();
	const finished = new AbortController();
	const signal = AbortSignal.any([interrupted, AbortSignal.timeout(STEP_TIMEOUT), finished.signal]);
	const aborted = Promise.withResolvers<never>();
	using _listener = addAbortListener(signal, () => aborted.reject(signal.reason));
	try {
		await Promise.race([aborted.promise, Promise.resolve().then(() => action(signal))]);
		results.push({ step: name, result: "passed", ms: Math.round(performance.now() - start) });
		console.log(`✓ ${name} (${Math.round(performance.now() - start)}ms)`);
	} catch (error) {
		if (informational) {
			results.push({ step: name, result: `unavailable: ${reason(error)}`, ms: Math.round(performance.now() - start) });
			console.log(`  ${name}: unavailable: ${reason(error)}`);
			return;
		}
		results.push({ step: name, result: `FAILED: ${reason(error)}`, ms: Math.round(performance.now() - start) });
		console.error(`✗ ${name}: ${reason(error)}`);
		throw error;
	} finally {
		finished.abort();
	}
}

async function until(test: () => boolean | Promise<boolean>, signal: AbortSignal) {
	for (;;) {
		signal.throwIfAborted();
		if (await test()) return;
		await delay(50, undefined, { signal });
	}
}

async function credentialLifetime() {
	// Match smoke.ts: use the real initialized home, but do not cause an OAuth refresh.
	const auth = JSON.parse((await readFile(AUTH_PATH, "utf8")).replace(/^\uFEFF/, "")) as Record<
		string,
		{ type?: string; expires?: number } | undefined
	>;
	const credential = auth[MODEL.provider];
	if (credential?.type === "oauth") {
		assert(
			(credential.expires ?? 0) > Date.now() + 5 * 60_000 + STEP_TIMEOUT + SHUTDOWN_TIMEOUT,
			`${MODEL.provider} OAuth would need a refresh during this run. Refresh the Argon login before running smoke.`,
		);
	}
}

async function processes() {
	const { stdout } = await exec("ps", ["-axo", "pid=,ppid=,command="]);
	return stdout.split("\n").flatMap((line) => {
		const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
		return match ? [{ pid: Number(match[1]), parent: Number(match[2]), command: match[3] ?? "" }] : [];
	});
}

async function main() {
	const interrupted = new AbortController();
	const interrupt = (signal: NodeJS.Signals) => interrupted.abort(new Error(`Interrupted by ${signal}`));
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", interrupt);
	const check = (name: string, action: (signal: AbortSignal) => Promise<void>) =>
		step(name, interrupted.signal, action, name === "Snapshot size report (informational)");
	const token = randomBytes(32).toString("base64url");
	const gateways: RunningGateway[] = [];
	const clients: WebSocketAgentClient[] = [];
	const ownedPids = new Set<number>();
	const sessionPaths = new Set<string>();
	const uploadedPaths = new Set<string>();
	const reportOpened = new Set<string>();
	let socketDirectory: string | undefined;
	let socketPath = "";
	let cwd: string | undefined;
	const approvalPath = join(homedir(), `.argon-acceptance-${randomUUID()}`);
	let backend: ChildProcess | undefined;
	let backendExit: Promise<string> | undefined;
	let client: WebSocketAgentClient;
	let mirror: SessionMirror | undefined;
	let state: SessionState | undefined;
	let sessionPath: string | undefined;
	const current = () => {
		assert(state, "Missing mirror state");
		return state;
	};
	const sessionId = () => current().sessionId;
	// Inspect only our direct children, then retain their identities for the final ps assertion.
	const bridgePids = async () => {
		const pids = (await processes())
			.filter((p) => p.parent === process.pid && /main\.ts\s+bridge(?:\s|$)/.test(p.command))
			.map((p) => p.pid);
		for (const pid of pids) ownedPids.add(pid);
		return pids;
	};
	const kill = (pid: number, signal: NodeJS.Signals) => {
		try {
			process.kill(pid, signal);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	};
	const emergency = () => {
		for (const pid of ownedPids) kill(pid, "SIGKILL");
	};
	process.once("exit", emergency);
	async function startBackend(signal: AbortSignal) {
		signal.throwIfAborted();
		backend = spawn(process.execPath, ["--import", "tsx", "packages/backend/src/main.ts"], {
			env: {
				...process.env,
				ARGON_HOME,
				ARGON_SOCKET: socketPath,
				ARGON_TOKEN: token,
				ARGON_LOG_LEVEL: "warn",
				ARGON_TITLE_MODEL: modelRef,
			},
			stdio: ["ignore", "ignore", "inherit"],
		});
		if (backend.pid) ownedPids.add(backend.pid);
		backendExit = new Promise((resolve) => {
			backend?.once("error", (error) => resolve(reason(error)));
			backend?.once("exit", (code, signal) => resolve(`exit ${signal ?? code}`));
		});
		await Promise.race([
			until(
				() =>
					new Promise<boolean>((resolve) => {
						const socket = createConnection({ path: socketPath, signal });
						socket.once("connect", () => {
							socket.destroy();
							resolve(true);
						});
						socket.once("error", () => resolve(false));
					}),
				signal,
			),
			backendExit.then((status) => {
				throw new Error(`Backend stopped during startup (${status})`);
			}),
		]);
	}
	async function stopBackend() {
		if (!backend || !backendExit) return;
		backend.kill("SIGTERM");
		await Promise.race([backendExit, delay(SHUTDOWN_TIMEOUT, undefined, { ref: false })]);
		backend.kill("SIGKILL");
		await backendExit;
	}
	async function gateway(rate?: number) {
		const g = await startGateway({
			allowedOrigins: ["http://acceptance.local"],
			throttleBytesPerSecond: rate,
			async resolveTarget(id) {
				if (id !== "acc") return undefined;
				return {
					spawn: {
						command: process.execPath,
						args: ["--import", "tsx", "packages/backend/src/main.ts", "bridge", "--socket", socketPath],
					},
					token: async () => token,
				};
			},
		});
		gateways.push(g);
		return g;
	}
	function connect(g: RunningGateway) {
		const c = new WebSocketAgentClient({
			url: g.url("acc"),
			token: g.token,
			clientName: "argon-remote-acceptance",
			WebSocketImpl: OriginWebSocket as unknown as typeof WebSocket,
		});
		clients.push(c);
		return c;
	}
	async function welcome(c: WebSocketAgentClient, signal: AbortSignal) {
		await until(() => {
			if (c.connection.status === "failed") throw new Error(c.connection.error.message);
			return c.connection.status === "connected";
		}, signal);
		await bridgePids();
	}
	async function synced(signal: AbortSignal) {
		await until(() => !!state && !mirror?.isSyncing(state.sessionId) && !!mirror?.get(state.sessionId), signal);
	}
	async function prompt(command: string, signal: AbortSignal, pending = false) {
		await credentialLifetime();
		signal.throwIfAborted();
		const started = new Set<string>();
		const unsubscribe = client.onSessionEvent(({ sessionId: id, event }) => {
			if (
				id === sessionId() &&
				event.type === "tool_started" &&
				event.name === "bash" &&
				(event.args as { command?: string } | null)?.command === command
			)
				started.add(event.toolCallId);
		});
		try {
			const result = await client.request("sessions.prompt", {
				sessionId: sessionId(),
				clientMessageId: randomUUID(),
				// In "ask" mode only a call that leaves the OS sandbox asks (permissions.ts isUnsandboxedBash).
				text: `Use the bash tool exactly once to run exactly this command: ${command}\n${
					pending ? "Set dangerouslyDisableSandbox to true on that call: it writes outside the project.\n" : ""
				}Wait for it to finish, then reply DONE. Do not use other tools.`,
			});
			assert.equal(result.disposition, "started");
			await until(() => (pending ? current().pendingInteractions.length > 0 : started.size > 0), signal);
			if (!pending)
				assert(
					Object.keys(current().tools).some((id) => started.has(id)),
					"Mirror did not apply tool_started",
				);
		} finally {
			unsubscribe();
		}
	}
	async function settled(signal: AbortSignal) {
		await synced(signal);
		await until(() => current().status === "idle" && !mirror?.isSyncing(sessionId()), signal);
		const last = current().items.findLast((item) => item.kind === "assistant");
		assert(last && !last.errorMessage, last?.errorMessage ?? "Missing assistant reply");
		assert(
			last.blocks.some((block) => block.type === "text" && block.text.includes("DONE")),
			"Missing DONE reply",
		);
	}
	async function breakBridge(signal: AbortSignal, stop: boolean) {
		const pids = await bridgePids();
		assert.equal(pids.length, 1, "Expected one bridge before fault injection");
		const pid = pids[0]!;
		let disconnectedAt: number | undefined;
		const unsubscribe = client.onConnectionChange((s) => {
			if (s.status === "disconnected") disconnectedAt ??= performance.now();
		});
		const start = performance.now();
		try {
			kill(pid, stop ? "SIGSTOP" : "SIGKILL");
			await until(() => disconnectedAt !== undefined, AbortSignal.any([signal, AbortSignal.timeout(35_000)]));
			const elapsed = Math.round(disconnectedAt! - start);
			console.log(`  ${stop ? "Half-open" : "Killed bridge"} disconnect detected in ${elapsed}ms`);
			assert(elapsed <= 35_000);
			results.push({ step: stop ? "Half-open detection" : "Bridge kill detection", result: "measured", ms: elapsed });
			await welcome(client, signal);
			assert(
				(await bridgePids()).some((p) => p !== pid),
				"No new bridge pid after reconnect",
			);
			if (stop) kill(pid, "SIGCONT");
			await until(async () => !(await processes()).some((p) => p.pid === pid), signal);
			await synced(signal);
		} finally {
			unsubscribe();
			if (stop) kill(pid, "SIGCONT");
		}
	}
	async function cleanup(signal: AbortSignal) {
		const errors: string[] = [];
		const attempt = async (action: () => Promise<unknown>) => {
			try {
				await action();
			} catch (error) {
				errors.push(reason(error));
			}
		};
		await attempt(async () => {
			for (const pid of await bridgePids()) kill(pid, "SIGCONT");
		});
		// Delete through the protocol while the backend is alive; offline fallback only removes files we created.
		for (const path of sessionPaths)
			await attempt(async () => {
				if (client?.connection.status === "connected")
					await client.request("sessions.delete", { sessionPath: path }, { timeoutMs: SHUTDOWN_TIMEOUT });
				else return;
				sessionPaths.delete(path);
			});
		for (const id of reportOpened)
			await attempt(async () => {
				if (client?.connection.status === "connected")
					await client.request("sessions.unload", { sessionId: id }, { timeoutMs: SHUTDOWN_TIMEOUT });
			});
		mirror?.dispose();
		for (const c of clients) c.close();
		for (const g of gateways) await attempt(() => g.close());
		await attempt(stopBackend);
		for (const path of sessionPaths) await attempt(() => rm(path, { force: true }));
		for (const path of uploadedPaths) await attempt(() => rm(path, { force: true }));
		await attempt(() => rm(approvalPath, { force: true }));
		if (cwd) await attempt(() => rm(cwd!, { recursive: true, force: true }));
		if (socketDirectory) await attempt(() => rm(socketDirectory!, { recursive: true, force: true }));
		await attempt(async () => {
			await until(
				async () =>
					!(await processes()).some(
						(p) =>
							ownedPids.has(p.pid) || (p.parent === process.pid && /packages\/backend\/src\/main\.ts/.test(p.command)),
					),
				signal,
			);
		});
		assert.equal(errors.length, 0, errors.join("\n"));
	}
	try {
		await check("Handshake via gateway", async (signal) => {
			const environment = JSON.parse(await readFile(join(ARGON_HOME, "environment.json"), "utf8")) as { id?: string };
			assert(environment.id, "ARGON_HOME has no initialized environment ID");
			await access(AUTH_PATH);
			socketDirectory = await mkdtemp(join(tmpdir(), "aa-"));
			socketPath = join(socketDirectory, "s");
			assert(Buffer.byteLength(socketPath) <= 100, "Unix socket path exceeds 100 bytes");
			await startBackend(signal);
			client = connect(await gateway());
			mirror = new SessionMirror(client);
			mirror.subscribe((_id, next) => {
				if (next && next.sessionPath === sessionPath) state = next;
			});
			await welcome(client, signal);
			assert(client.connection.status === "connected" && client.connection.instanceId, "Welcome missing instanceId");
			assert(client.hasCapability("heartbeat"));
			assert(client.hasCapability("upload.chunked"));
		});
		await check("Run survives bridge kill", async (signal) => {
			cwd = await mkdtemp(join(tmpdir(), "argon-acceptance-"));
			state = await mirror!.create(cwd);
			sessionPath = state.sessionPath;
			assert(sessionPath);
			sessionPaths.add(sessionPath);
			await client.request("sessions.setModel", { sessionId: sessionId(), model: MODEL });
			await client.request("sessions.setThinkingLevel", { sessionId: sessionId(), level: "low" });
			await client.request("sessions.setPermissionMode", { sessionId: sessionId(), mode: "auto" });
			await prompt("sleep 8 && echo survived > survived.txt", signal);
			await breakBridge(signal, false);
			await settled(signal);
			assert.equal((await readFile(join(cwd, "survived.txt"), "utf8")).trim(), "survived");
			const attached = await client.request("sessions.attach", { sessionId: sessionId() });
			assert("snapshot" in attached);
			// Compare as the wire sees it: a key holding undefined and a missing key are the same JSON.
			const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown;
			assert.deepEqual(json(current()), json(attached.snapshot.state));
		});
		await check("Half-open link", async (signal) => {
			await prompt("sleep 25 && echo halfopen > halfopen.txt", signal);
			await breakBridge(signal, true);
			await settled(signal);
			assert.equal((await readFile(join(cwd!, "halfopen.txt"), "utf8")).trim(), "halfopen");
		});
		if (process.platform !== "darwin") {
			console.log("Approval across reconnect: skipped (no sandbox ask mode)");
			results.push({ step: "Approval across reconnect", result: "skipped (no sandbox ask mode)", ms: 0 });
		} else
			await check("Approval across reconnect, answered once", async (signal) => {
				await client.request("sessions.setPermissionMode", { sessionId: sessionId(), mode: "ask" });
				const command = `touch '${approvalPath.replaceAll("'", "'\\''")}'`;
				await prompt(command, signal, true);
				const interaction = current().pendingInteractions[0]!;
				assert.equal(interaction.kind, "tool_approval");
				await breakBridge(signal, false);
				assert(current().pendingInteractions.some((i) => i.id === interaction.id));
				const second = connect(gateways[0]!);
				try {
					await welcome(second, signal);
					await second.request("sessions.attach", { sessionId: sessionId() });
					const params = {
						sessionId: sessionId(),
						interactionId: interaction.id,
						response: { decision: "allow" as const },
					};
					assert.equal((await client.request("interactions.respond", params)).accepted, true);
					assert.equal((await second.request("interactions.respond", params)).accepted, false);
					await settled(signal);
					await access(approvalPath);
					const calls = Object.values(current().tools).filter(
						(t) => t.name === "bash" && (t.args as { command?: string } | null)?.command === command,
					);
					assert.equal(calls.length, 1, "Command must appear as exactly one bash call");
				} finally {
					second.close();
				}
			});
		await check("Backend restart", async (signal) => {
			assert(client.connection.status === "connected");
			const instanceId = client.connection.instanceId;
			let reopened = false;
			const unsubscribe = mirror!.subscribe((_id, next) => {
				if (
					next &&
					next.sessionPath === sessionPath &&
					client.connection.status === "connected" &&
					client.connection.instanceId !== instanceId &&
					!mirror!.isSyncing(next.sessionId)
				)
					reopened = true;
			});
			try {
				await stopBackend();
				await startBackend(signal);
				await until(
					() => client.connection.status === "connected" && client.connection.instanceId !== instanceId && reopened,
					signal,
				);
				assert.equal(current().sessionPath, sessionPath);
				assert(
					current().items.some(
						(item) =>
							item.kind === "assistant" && item.blocks.some((b) => b.type === "text" && b.text.includes("DONE")),
					),
					"Reopened transcript lost DONE",
				);
			} finally {
				unsubscribe();
			}
		});
		await check("Slow link upload", async (signal) => {
			const slow = connect(await gateway(256 * 1024));
			await welcome(slow, signal);
			let disconnects = 0;
			let changes = 0;
			const unsubscribe = slow.onConnectionChange((s) => {
				changes++;
				if (s.status === "disconnected") disconnects++;
			});
			let uploadId: string | undefined;
			try {
				const data = randomBytes(4 * 1024 * 1024);
				const begun = await slow.request("files.uploadBegin", { name: "remote-acceptance.bin", size: data.length });
				uploadId = begun.uploadId;
				assert(begun.chunkSize > 0);
				for (let offset = 0; offset < data.length; offset += begun.chunkSize) {
					signal.throwIfAborted();
					const chunk = data.subarray(offset, offset + begun.chunkSize);
					const ack: { received: number } = await slow.request("files.uploadChunk", {
						uploadId,
						offset,
						data: chunk.toString("base64"),
					});
					assert.equal(ack.received, offset + chunk.length);
				}
				const { path } = await slow.request("files.uploadCommit", { uploadId, sha256: sha256(data) });
				uploadId = undefined;
				uploadedPaths.add(path);
				assert.equal(sha256(await readFile(path)), sha256(data));
				assert.equal(disconnects, 0);
				console.log(`  Connection changes: ${changes}; disconnects: ${disconnects}`);
			} finally {
				if (uploadId)
					await slow
						.request("files.uploadAbort", { uploadId }, { timeoutMs: SHUTDOWN_TIMEOUT })
						.catch((e) => console.error(`Upload abort: ${reason(e)}`));
				unsubscribe();
				slow.close();
			}
		});
		await check("Snapshot size report (informational)", async (signal) => {
			try {
				const root = join(ARGON_HOME, "agent", "sessions");
				const entries = await readdir(root, { recursive: true, withFileTypes: true });
				const files = await Promise.all(
					entries
						.filter((e) => e.isFile() && e.name.endsWith(".jsonl"))
						.map(async (e) => {
							const path = join(e.parentPath, e.name);
							return { path, bytes: (await stat(path)).size };
						}),
				);
				const reportClient = connect(await gateway(1024 * 1024));
				await welcome(reportClient, signal);
				try {
					for (const file of files.sort((a, b) => b.bytes - a.bytes).slice(0, 5)) {
						signal.throwIfAborted();
						let openedId: string | undefined;
						try {
							const before = await client.request("sessions.list", {});
							const loaded = before.sessions.some((s) => s.sessionPath === file.path && s.loaded);
							const start = performance.now();
							const snapshot = await reportClient.request("sessions.open", { sessionPath: file.path });
							const ms = Math.round(performance.now() - start);
							if (!loaded) {
								openedId = snapshot.state.sessionId;
								reportOpened.add(openedId);
							}
							const json = Buffer.from(JSON.stringify(snapshot));
							console.log(
								`  ${file.path}: disk=${file.bytes}B snapshot=${json.length}B deflateRaw=${deflateRawSync(json).length}B open=${ms}ms @1MiB/s`,
							);
						} catch (error) {
							console.log(`  ${file.path}: report unavailable: ${reason(error)}`);
						} finally {
							if (openedId) {
								await client.request("sessions.unload", { sessionId: openedId });
								reportOpened.delete(openedId);
							}
						}
					}
				} finally {
					reportClient.close();
				}
			} catch (error) {
				console.log(`  Snapshot report unavailable: ${reason(error)}`);
			}
		});
	} catch {
		process.exitCode = 1;
	} finally {
		// Cleanup is attempted even when the first step fails or SIGINT interrupts a run.
		try {
			await step("Cleanup", new AbortController().signal, cleanup);
		} catch {
			process.exitCode = 1;
			emergency();
		}
		process.removeListener("exit", emergency);
		process.removeListener("SIGINT", interrupt);
		process.removeListener("SIGTERM", interrupt);
		console.table(results);
	}
}

await main();
