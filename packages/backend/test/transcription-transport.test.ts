import { afterEach, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => ({ constructor: vi.fn(), dispatcher: vi.fn() }));
vi.mock("undici", () => ({
	WebSocket: class {
		constructor(...args: unknown[]) {
			// biome-ignore lint/correctness/noConstructorReturn: replace the network socket with the test transport.
			return transport.constructor(...args);
		}
	},
	getGlobalDispatcher: transport.dispatcher,
}));

import { connectWebSocket } from "../vendor/realtime-transcribe/websocket.ts";

class Socket extends EventTarget {
	close = vi.fn();
	send = vi.fn();
}
afterEach(() => {
	vi.useRealTimers();
	vi.clearAllMocks();
});

it("passes auth headers and the current backend dispatcher to each WebSocket", async () => {
	for (const dispatcher of [{ proxy: "host" }, { proxy: "manual" }, { proxy: "direct" }]) {
		const socket = new Socket();
		transport.constructor.mockImplementation(() => socket);
		transport.dispatcher.mockReturnValue(dispatcher);
		const pending = connectWebSocket(
			"wss://api.openai.com/v1/realtime?intent=transcription",
			new Headers({ authorization: "Bearer test", "OpenAI-Beta": "responses=experimental" }),
		);
		expect(transport.constructor).toHaveBeenLastCalledWith("wss://api.openai.com/v1/realtime?intent=transcription", {
			headers: { authorization: "Bearer test" },
			dispatcher,
		});
		socket.dispatchEvent(new Event("open"));
		await expect(pending).resolves.toBe(socket);
	}
});

it.each(["abort", "timeout", "error", "close"])(
	"closes and rejects on setup %s without leaking transport errors",
	async (kind) => {
		vi.useFakeTimers();
		const socket = new Socket();
		transport.constructor.mockImplementation(() => socket);
		const abort = new AbortController();
		const pending = connectWebSocket("wss://api.openai.com", new Headers(), abort.signal, 100);
		const rejected = expect(pending).rejects.toThrow(
			kind === "abort" ? "Transcription connection cancelled" : "Transcription connection failed",
		);
		if (kind === "abort") abort.abort();
		else if (kind === "timeout") await vi.advanceTimersByTimeAsync(100);
		else socket.dispatchEvent(new Event(kind));
		await rejected;
		expect(socket.close).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	},
);

it("does not open a socket when already cancelled", async () => {
	await expect(connectWebSocket("wss://api.openai.com", new Headers(), AbortSignal.abort())).rejects.toThrow(
		"cancelled",
	);
	expect(transport.constructor).not.toHaveBeenCalled();
});
