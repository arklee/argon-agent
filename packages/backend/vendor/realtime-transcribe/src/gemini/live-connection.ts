/// <reference lib="es2024.promise" /> // Argon: backend runtime supports Promise.withResolvers.
// Argon: replace ws with the shared undici dispatcher and injected connector.
import { connectWebSocket, closeWebSocketSilently } from "../../websocket.ts";
import type { WebSocketLike } from "../openai/types.ts";
import { isRecord } from "../../record.ts";

const ENDPOINT =
	"wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const CONNECT_TIMEOUT_MS = 15_000;
const MAX_PENDING_BYTES = 256 * 1024;

export class GeminiLiveConnection {
	private socket: WebSocketLike | undefined;
	private readonly setup = Promise.withResolvers<void>();
	private readonly setupTimer: ReturnType<typeof setTimeout>;
	private readonly abort = new AbortController(); // Argon: cancel in-flight handshake.
	private state: "connecting" | "open" | "closed" = "connecting";

	constructor(options: {
		key: string;
		setup: Record<string, unknown>;
		connector?: typeof connectWebSocket;
		onContent(message: Record<string, unknown>): void;
		onError(error: Error, disconnected: boolean): void;
	}) {
		const url = new URL(ENDPOINT);
		url.searchParams.set("key", options.key);
		void this.setup.promise.catch(() => {});
		const fail = () => {
			if (this.state === "closed") return;
			const established = this.state === "open";
			const error = new Error("Voice connection failed"); // Argon: never forward credential-bearing errors.
			this.retire(error);
			if (established) options.onError(error, true);
		};
		this.setupTimer = setTimeout(fail, CONNECT_TIMEOUT_MS);
		void (options.connector ?? connectWebSocket)(url.toString(), new Headers(), this.abort.signal, CONNECT_TIMEOUT_MS)
			.then((socket) => {
				if (this.state === "closed") {
					closeWebSocketSilently(socket);
					return;
				}
				this.socket = socket;
				socket.addEventListener("message", (raw) => {
					if (this.state === "closed") return;
					try {
						// Argon: undici can deliver Live JSON as binary frames; bound before decoding/parsing.
						if (!isRecord(raw) || !(typeof raw.data === "string" || raw.data instanceof ArrayBuffer)) throw new Error();
						if (raw.data instanceof ArrayBuffer && raw.data.byteLength > 72 * 1024) throw new Error();
						const data = typeof raw.data === "string" ? raw.data : Buffer.from(raw.data).toString("utf8");
						if (typeof raw.data === "string" && Buffer.byteLength(data) > 72 * 1024) throw new Error();
						const message: unknown = JSON.parse(data);
						if (!isRecord(message) || "error" in message) throw new Error();
						if (this.state === "connecting") {
							if (!isRecord(message.setupComplete)) throw new Error();
							this.state = "open";
							clearTimeout(this.setupTimer);
							this.setup.resolve();
						}
						options.onContent(message);
					} catch { fail(); }
				});
				socket.addEventListener("error", fail);
				socket.addEventListener("close", fail);
				socket.send(JSON.stringify({ setup: options.setup }));
			}).catch(fail);
	}

	get ready(): Promise<void> { return this.setup.promise; }
	get open(): boolean { return this.state === "open"; }

	send(message: unknown): void {
		if (this.state !== "open") throw new Error("Voice session is not open");
		if ((this.socket?.bufferedAmount ?? 0) > MAX_PENDING_BYTES) throw new Error("Voice connection cannot keep up with audio");
		this.socket!.send(JSON.stringify(message));
	}

	audio(pcm: Buffer): void {
		if (!pcm.length) return;
		this.send({ realtimeInput: { audio: { mimeType: "audio/pcm;rate=16000", data: pcm.toString("base64") } } });
	}

	async close(): Promise<void> {
		// Argon: do not wait indefinitely for the remote close handshake.
		this.retire(new Error("Voice session cancelled"));
	}

	private retire(error: Error): void {
		if (this.state === "closed") return;
		this.state = "closed";
		clearTimeout(this.setupTimer);
		this.setup.reject(error);
		this.abort.abort();
		if (this.socket) closeWebSocketSilently(this.socket);
		this.socket = undefined;
	}
}
