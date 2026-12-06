import { getGlobalDispatcher, WebSocket } from "undici";
import type { WebSocketLike } from "./src/openai/types.ts";

/** Use the same dispatcher as backend fetch: settings, host proxy and NO_PROXY all apply. */
export function connectWebSocket(
	url: string,
	headers: Headers,
	signal?: AbortSignal,
	connectTimeoutMs = 10_000,
	_env?: Record<string, string>,
): Promise<WebSocketLike> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(new Error("Transcription connection cancelled"));
		// Match the upstream connector: model-specific beta flags do not apply to transcription.
		const wsHeaders = new Headers(headers);
		wsHeaders.delete("openai-beta");
		const socket = new WebSocket(url, {
			headers: Object.fromEntries(wsHeaders.entries()),
			dispatcher: getGlobalDispatcher(),
		});
		socket.binaryType = "arraybuffer";
		const cleanup = () => {
			clearTimeout(timer);
			socket.removeEventListener("open", onOpen);
			socket.removeEventListener("error", onError);
			socket.removeEventListener("close", onError);
			signal?.removeEventListener("abort", onAbort);
		};
		const onOpen = () => {
			cleanup();
			resolve(socket);
		};
		const onError = () => {
			cleanup();
			closeWebSocketSilently(socket);
			reject(new Error("Transcription connection failed"));
		};
		const onAbort = () => {
			cleanup();
			closeWebSocketSilently(socket);
			reject(new Error("Transcription connection cancelled"));
		};
		const timer = setTimeout(onError, connectTimeoutMs);
		socket.addEventListener("open", onOpen);
		socket.addEventListener("error", onError);
		socket.addEventListener("close", onError);
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) onAbort();
	});
}

export function closeWebSocketSilently(socket: WebSocketLike): void {
	try {
		socket.close(1000, "done");
	} catch {
		// Closing a failed transport is best effort.
	}
}

/** Remote error payloads may echo credentials or audio; never propagate them to RPC logs. */
export function extractWebSocketError(_event: unknown): Error {
	return new Error("Transcription connection failed");
}
