import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { Duplex, type Readable, type Writable } from "node:stream";
import type { ServerFrame } from "@argon/shared";
import WebSocket, { WebSocketServer } from "ws";
import { log } from "../log.ts";
import { Throttle } from "./throttle.ts";

/**
 * Wraps child stdio in a Duplex without putting `readable` into flowing mode prematurely.
 * Attaching a separate `data` listener alongside `Duplex.from` drops bytes whenever `ws`
 * pauses the stream during async `perMessageDeflate` decompression.
 */
function createBridgeStream(readable: Readable, writable: Writable, onBytes: () => void): Duplex {
	let reading = false;
	const pump = () => {
		if (!reading) return;
		while (reading) {
			const chunk = readable.read() as Buffer | null;
			if (chunk === null) break;
			onBytes();
			if (!duplex.push(chunk)) {
				reading = false;
				break;
			}
		}
	};
	const onReadable = () => pump();
	const onEnd = () => {
		reading = false;
		duplex.push(null);
	};
	const onError = (error: Error) => {
		duplex.destroy(error);
	};
	const duplex = new Duplex({
		read() {
			reading = true;
			pump();
		},
		write(chunk: Buffer, encoding, callback) {
			writable.write(chunk, encoding, (error) => callback(error ?? null));
		},
		final(callback) {
			writable.end(() => callback());
		},
		destroy(error, callback) {
			reading = false;
			readable.removeListener("readable", onReadable);
			readable.removeListener("end", onEnd);
			readable.removeListener("error", onError);
			writable.removeListener("error", onError);
			if (!readable.destroyed) readable.destroy();
			if (!writable.destroyed) writable.destroy();
			callback(error);
		},
	});
	readable.on("readable", onReadable);
	readable.once("end", onEnd);
	readable.on("error", onError);
	writable.on("error", onError);
	return duplex;
}

export interface BridgeSpawn {
	command: string;
	args: string[];
	env?: NodeJS.ProcessEnv;
	cwd?: string;
}
export interface RemoteTarget {
	spawn: BridgeSpawn;
	token: () => Promise<string>;
}
export type LinkState =
	| { connectionId: string; state: "connecting" | "connected" }
	| { connectionId: string; state: "lost"; reason: string };
export class TargetError extends Error {
	constructor(
		message: string,
		readonly failure: string,
		readonly fatal: boolean,
	) {
		super(message);
	}
}

function shortReason(message: string): string {
	return Buffer.from(message.split(/[\r\n]|token\s*[:=]|[A-Za-z0-9_+/=-]{32,}/i)[0] ?? "")
		.subarray(0, 120)
		.toString("utf8")
		.replace(/�$/, "");
}

export interface GatewayOptions {
	inspectWelcome?(
		connectionId: string,
		welcome: Extract<ServerFrame, { kind: "welcome" }>,
	): Promise<TargetError | undefined>;
	allowedOrigins: string[];
	resolveTarget(connectionId: string): Promise<RemoteTarget | undefined>;
	heartbeat?: { intervalMs: number; timeoutMs: number };
	throttleBytesPerSecond?: number;
}
export interface RunningGateway {
	port: number;
	token: string;
	url(connectionId: string): string;
	onLinkState(listener: (state: LinkState) => void): () => void;
	close(): Promise<void>;
}

/**
 * Why a bridge process ended, for the renderer (close reason, ≤120 bytes). The bridge reports
 * failures as one JSON line on stderr (`{ ok: false, code, message }`); anything else stays generic
 * because raw stderr (ssh banners, shell noise) is not meant for the UI.
 */
export function bridgeExitReason(exitCode: number | null, stderr: Buffer): string {
	const lines = stderr.toString("utf8").trim().split("\n");
	try {
		const report = JSON.parse(lines.at(-1) ?? "") as { ok?: boolean; code?: unknown; message?: unknown };
		if (report.ok === false && typeof report.code === "string") {
			const detail = typeof report.message === "string" ? `${report.code}: ${report.message}` : report.code;
			return shortReason(detail);
		}
	} catch {}
	return exitCode === null || exitCode === 0 ? "remote ended" : `bridge exited (${exitCode})`;
}

export async function startGateway(options: GatewayOptions): Promise<RunningGateway> {
	const rate = options.throttleBytesPerSecond;
	if (rate !== undefined && (!Number.isFinite(rate) || rate < 10))
		throw new Error("Invalid throttle rate (minimum 10 bytes/s)");
	const { intervalMs = 5000, timeoutMs = 20000 } = options.heartbeat ?? {};
	if (intervalMs <= 0 || timeoutMs <= 0) throw new Error("Invalid heartbeat interval");
	const token = randomBytes(32).toString("base64url");
	const listeners = new Set<(state: LinkState) => void>();
	const links = new Set<() => void>();
	const children = new Set<Promise<void>>();
	const server = createServer((_req, res) => {
		res.writeHead(404);
		res.end();
	});
	const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
	let port = 0;
	let closing = false;
	server.on("upgrade", (req, socket, head) => {
		let id: string | undefined;
		try {
			const match = /^\/c\/([^/?#]+)$/.exec(req.url ?? "");
			if (match?.[1]) id = decodeURIComponent(match[1]);
		} catch {}
		if (
			closing ||
			!id ||
			![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host ?? "") ||
			!req.headers.origin ||
			!options.allowedOrigins.includes(req.headers.origin)
		) {
			socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		const connectionId = id;
		wss.handleUpgrade(req, socket, head, (renderer) => connectRenderer(renderer, connectionId));
	});

	function connectRenderer(renderer: WebSocket, connectionId: string): void {
		let authenticated = false;
		let ended = false;
		let child: ChildProcessWithoutNullStreams | undefined;
		let remote: WebSocket | undefined;
		let stream: Duplex | undefined;
		let stderr = Buffer.alloc(0);
		let remoteToken: string | undefined;
		let lastBytesAt = Date.now();
		let lastTick = lastBytesAt;
		let queued: string[] = [];
		let queuedBytes = 0;
		let ready = false;
		let firstFrame = true;
		let inspecting = false;
		const incoming: string[] = [];
		let incomingBytes = 0;
		const transforms: Throttle[] = [];
		const emit = (state: LinkState) => {
			for (const listener of listeners) listener(state);
		};
		const authTimer = setTimeout(() => fatal("unauthorized", 4401), 10000);
		const timer = setInterval(() => {
			const now = Date.now();
			if (now - lastTick > intervalMs * 2) lastBytesAt = now;
			lastTick = now;
			if (!remote || ended) return;
			if (now - lastBytesAt >= timeoutMs) {
				finish(4001, "link timeout");
				return;
			}
			if (remote.readyState === WebSocket.OPEN) remote.ping();
		}, intervalMs);
		const pressure = setInterval(() => {
			if (!remote || ended) return;
			if (remote.bufferedAmount < 4 * 1024 * 1024 && renderer.isPaused) renderer.resume();
			if (renderer.bufferedAmount < 4 * 1024 * 1024 && remote.isPaused) remote.resume();
		}, 25);
		function finish(code = 4002, reason = "remote ended"): void {
			reason = reason.replaceAll(token, "[redacted]");
			if (remoteToken) reason = reason.replaceAll(remoteToken, "[redacted]");
			reason = shortReason(reason);
			if (ended) return;
			ended = true;
			clearTimeout(authTimer);
			clearInterval(timer);
			clearInterval(pressure);
			links.delete(stop);
			queued = [];
			if (authenticated) emit({ connectionId, state: "lost", reason });
			if (authenticated && reason !== "gateway closed" && renderer.readyState !== WebSocket.CLOSED) {
				log.warn(`remote bridge ended: ${reason}`);
			}
			if (renderer.readyState === WebSocket.OPEN) renderer.close(code, reason);
			// Bound even an unresponsive close handshake; never leave a paused socket alive.
			renderer.resume();
			const force = setTimeout(() => renderer.terminate(), 3000);
			force.unref();
			renderer.once("close", () => clearTimeout(force));
			if (remote?.readyState === WebSocket.OPEN) remote.close();
			else remote?.terminate();
			stream?.destroy();
			for (const transform of transforms) transform.destroy();
			if (child) {
				child.stdin.end();
				child.kill("SIGTERM");
				const kill = setTimeout(() => child?.kill("SIGKILL"), 3000);
				kill.unref();
				child.once("close", () => clearTimeout(kill));
			}
		}
		/**
		 * The WebSocket over the bridge usually notices the end before the bridge process exits; give the
		 * process a moment so the renderer learns its reason (e.g. "unreachable") instead of a generic one.
		 */
		function endFromRemote(): void {
			if (ended) return;
			const running = child && child.exitCode === null && child.signalCode === null;
			if (!running) {
				finish(4002, bridgeExitReason(child?.exitCode ?? null, stderr));
				return;
			}
			const fallback = setTimeout(() => finish(), 1000);
			fallback.unref();
			child?.once("close", () => clearTimeout(fallback));
		}
		const stop = () => finish(4002, "gateway closed");
		links.add(stop);
		function fatal(code: string, closeCode: number): void {
			if (ended) return;
			renderer.send(JSON.stringify({ kind: "fatal", error: { code, message: code } }));
			finish(closeCode, code);
		}
		function relay(destination: WebSocket, source: WebSocket, text: string): void {
			if (destination.readyState !== WebSocket.OPEN) return;
			destination.send(text, { binary: false }, (error) => {
				if (error) finish();
			});
			if (destination.bufferedAmount > 16 * 1024 * 1024) source.pause();
		}
		function targetFailed(error: unknown, forceFatal = false): void {
			if (ended) return;
			let reason = error instanceof Error ? error.message : "remote ended";
			reason = reason.replaceAll(token, "[redacted]");
			if (remoteToken) reason = reason.replaceAll(remoteToken, "[redacted]");
			reason = shortReason(reason);
			if (forceFatal || (error instanceof TargetError && error.fatal))
				renderer.send(JSON.stringify({ kind: "fatal", error: { code: "remote_unavailable", message: reason } }));
			finish(4002, reason);
		}
		async function open(hello: Record<string, unknown>): Promise<void> {
			try {
				const target = await options.resolveTarget(connectionId);
				if (ended) return;
				if (!target) {
					fatal("not_found", 4404);
					return;
				}
				child = spawn(target.spawn.command, target.spawn.args, {
					env: target.spawn.env,
					cwd: target.spawn.cwd,
					stdio: "pipe",
					shell: false,
					windowsHide: true,
				});
				const completion = new Promise<void>((resolve) => child?.once("close", () => resolve()));
				children.add(completion);
				void completion.then(() => children.delete(completion));
				child.stderr.on("data", (data: Buffer) => {
					stderr = Buffer.concat([stderr, data]).subarray(-4096);
				});
				child.on("error", (error) => finish(4002, `bridge failed: ${error.message}`.slice(0, 120)));
				// "close", not "exit": stderr may still be draining when the process exits.
				child.on("close", (code) => finish(4002, bridgeExitReason(code, stderr)));
				child.stdin.on("error", () => endFromRemote());
				child.stdout.on("error", () => endFromRemote());
				let readable: Readable = child.stdout;
				let writable: Writable = child.stdin;
				if (rate) {
					const incoming = new Throttle(rate);
					const outgoing = new Throttle(rate);
					transforms.push(incoming, outgoing);
					incoming.on("error", () => finish());
					outgoing.on("error", () => finish());
					readable = child.stdout.pipe(incoming);
					outgoing.pipe(child.stdin);
					writable = outgoing;
				}
				stream = createBridgeStream(readable, writable, () => {
					lastBytesAt = Date.now();
				});
				stream.on("error", () => endFromRemote());
				remote = new WebSocket("ws://argon-remote/", {
					createConnection: () => stream as import("node:net").Socket,
					perMessageDeflate: { threshold: 1024 },
					maxPayload: 64 * 1024 * 1024,
				});
				lastBytesAt = Date.now();
				remote.on("ping", () => {
					lastBytesAt = Date.now();
				});
				remote.on("pong", () => {
					lastBytesAt = Date.now();
				});
				remote.on("error", () => endFromRemote());
				remote.on("close", () => endFromRemote());
				remote.on("message", (data) => {
					lastBytesAt = Date.now();
					const text = data.toString();
					if (ended) return;
					if (inspecting) {
						incomingBytes += Buffer.byteLength(text);
						if (incomingBytes > 32 * 1024 * 1024 || incoming.length >= 1000) finish(1009, "queue limit exceeded");
						else incoming.push(text);
						return;
					}
					if (!firstFrame) {
						relay(renderer, remote!, text);
						return;
					}
					firstFrame = false;
					inspecting = true;
					void (async () => {
						let frame: ServerFrame | undefined;
						try {
							frame = JSON.parse(text);
						} catch {}
						const error = frame?.kind === "welcome" ? await options.inspectWelcome?.(connectionId, frame) : undefined;
						if (ended) return;
						if (error) {
							targetFailed(error, true);
							return;
						}
						relay(renderer, remote!, text);
						if (frame?.kind !== "fatal") emit({ connectionId, state: "connected" });
						inspecting = false;
						for (const next of incoming) relay(renderer, remote!, next);
						incoming.length = 0;
					})().catch((error) => targetFailed(error, true));
				});
				remote.on("open", async () => {
					try {
						remoteToken = await target.token();
						if (ended) return;
						remote!.send(JSON.stringify({ ...hello, token: remoteToken }));
						ready = true;
						for (const frame of queued) relay(remote!, renderer, frame);
						queued = [];
						queuedBytes = 0;
					} catch {
						finish();
					}
				});
			} catch (error) {
				targetFailed(error);
			}
		}
		renderer.on("error", () => finish());
		renderer.on("close", () => finish());
		renderer.on("message", (data) => {
			if (ended) return;
			const text = data.toString();
			let frame: Record<string, unknown> | undefined;
			try {
				frame = JSON.parse(text);
			} catch {}
			if (!authenticated) {
				const supplied = typeof frame?.token === "string" ? Buffer.from(frame.token) : Buffer.alloc(0);
				const expected = Buffer.from(token);
				if (frame?.kind !== "hello" || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
					fatal("unauthorized", 4401);
					return;
				}
				authenticated = true;
				clearTimeout(authTimer);
				emit({ connectionId, state: "connecting" });
				void open(frame);
			} else if (frame?.kind === "ping") {
				renderer.send(JSON.stringify({ kind: "pong", nonce: frame.nonce }));
			} else if (ready && remote) relay(remote, renderer, text);
			else {
				queuedBytes += Buffer.byteLength(text);
				if (queued.length >= 1000 || queuedBytes > 32 * 1024 * 1024) finish(1009, "queue limit exceeded");
				else queued.push(text);
			}
		});
	}
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	port = (server.address() as import("node:net").AddressInfo).port;
	return {
		port,
		token,
		url: (id) => `ws://127.0.0.1:${port}/c/${encodeURIComponent(id)}`,
		onLinkState: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		async close() {
			closing = true;
			for (const stop of links) stop();
			for (const client of wss.clients) client.terminate();
			wss.close();
			await Promise.all([new Promise<void>((resolve) => server.close(() => resolve())), ...children]);
		},
	};
}
