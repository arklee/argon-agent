/// <reference lib="es2024.promise" />
import { isRecord } from "./record.ts";
import { dictationUrl, receiveTranscript } from "./src/grok/dictation.ts";
import type { WebSocketLike } from "./src/openai/types.ts";
import { Pcm24To16 } from "./src/shared/pcm24-to-16.ts";
import { closeWebSocketSilently, connectWebSocket } from "./websocket.ts";

/** Argon-owned lifecycle adapter for client-fed PCM. */
export class XaiDictation {
	private socket?: WebSocketLike;
	private readonly abort = new AbortController();
	private readonly ready = Promise.withResolvers<void>();
	private readonly done = Promise.withResolvers<string>();
	private readonly input = new Pcm24To16();
	private readonly segments: string[] = [];
	private hasAudio = false;
	private closed = false;
	private timer?: ReturnType<typeof setTimeout>;
	constructor(
		private readonly headers: Headers,
		private readonly language: string | undefined,
		private readonly onError: () => void,
		private readonly connector = connectWebSocket,
	) {
		void this.ready.promise.catch(() => {});
		void this.done.promise.catch(() => {});
	}

	async start(): Promise<void> {
		const socket = await this.connector(dictationUrl(this.language), this.headers, this.abort.signal, 15_000);
		if (this.closed) {
			closeWebSocketSilently(socket);
			throw new Error("Voice session cancelled");
		}
		this.socket = socket;
		this.timer = setTimeout(() => this.fail(), 10_000);
		socket.addEventListener("message", (raw) => {
			if (this.closed) return;
			try {
				if (!isRecord(raw) || typeof raw.data !== "string" || Buffer.byteLength(raw.data) > 72 * 1024)
					throw new Error();
				const event: unknown = JSON.parse(raw.data);
				if (!isRecord(event) || typeof event.type !== "string" || event.type === "error") throw new Error();
				if (event.type === "transcript.created") {
					clearTimeout(this.timer);
					this.ready.resolve();
				}
				const text = receiveTranscript(event, this.segments);
				if (Buffer.byteLength(this.segments.join(" ")) > 64 * 1024 || (text && Buffer.byteLength(text) > 64 * 1024))
					throw new Error();
				if (text !== undefined) this.done.resolve(text.trim());
			} catch {
				this.fail();
			}
		});
		socket.addEventListener("error", () => this.fail());
		socket.addEventListener("close", () => this.fail());
		await this.ready.promise;
	}

	append(pcm: Buffer): void {
		if (this.closed) throw new Error("Voice session closed");
		if (pcm.length > 0) this.hasAudio = true;
		this.sendAudio(this.input.convert(pcm));
	}

	async finish(): Promise<string> {
		if (!this.hasAudio) {
			this.close();
			return "";
		}
		this.sendAudio(this.input.flush());
		this.timer = setTimeout(() => this.fail(), 10_000);
		this.socket!.send(JSON.stringify({ type: "audio.done" }));
		try {
			return await this.done.promise;
		} finally {
			this.close();
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		clearTimeout(this.timer);
		this.abort.abort();
		this.ready.reject(new Error("Voice session cancelled"));
		this.done.reject(new Error("Voice session cancelled"));
		if (this.socket) closeWebSocketSilently(this.socket);
		this.socket = undefined;
	}

	private sendAudio(pcm: Buffer): void {
		if ((this.socket?.bufferedAmount ?? 0) > 256 * 1024) throw new Error("Voice connection cannot keep up with audio");
		if (pcm.length) this.socket!.send(pcm);
	}

	private fail(): void {
		if (this.closed) return;
		this.ready.reject(new Error("Voice connection failed"));
		this.done.reject(new Error("Voice transcription failed"));
		this.close();
		this.onError();
	}
}
