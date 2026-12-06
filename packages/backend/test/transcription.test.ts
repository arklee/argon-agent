import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthResult } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	MAX_AUDIO_APPEND_LENGTH,
	MAX_TRANSCRIPTION_LIFETIME_MS,
	resolveTranscriptionAuth,
	type TranscriptionRuntime,
	TranscriptionStreams,
	transcriptionStatus,
} from "../src/transcription.ts";
import { TranscriptionKeyStore } from "../src/transcription-services.ts";
import type { WebSocketLike } from "../vendor/realtime-transcribe/src/openai/types.ts";
import { Pcm24To16 } from "../vendor/realtime-transcribe/src/shared/pcm24-to-16.ts";

const token = `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "account-1" } })).toString("base64url")}.signature`;
function runtime(credentials: Record<string, AuthResult> = { openai: { auth: { apiKey: "test-key" } } }) {
	return {
		getAuth: vi.fn(async (id: string) => credentials[id]),
		getProviderAuthStatus: vi.fn((id: string) => ({ configured: !!credentials[id] })),
		getProvider: vi.fn((id: string) => {
			const baseUrls: Record<string, string> = {
				"openai-codex": "https://chatgpt.com/backend-api",
				openai: "https://api.openai.com/v1",
				xai: "https://api.x.ai/v1",
				google: "https://generativelanguage.googleapis.com/v1beta",
			};
			return { baseUrl: baseUrls[id] } as ReturnType<TranscriptionRuntime["getProvider"]>;
		}),
		isUsingOAuth: vi.fn(() => false),
	} satisfies TranscriptionRuntime;
}

class FakeSocket implements WebSocketLike {
	readonly listeners = new Map<string, Set<(event: unknown) => void>>();
	readonly sent: Record<string, unknown>[] = [];
	readonly binary: Buffer[] = [];
	close = vi.fn();
	send(data: string | Buffer) {
		if (Buffer.isBuffer(data)) {
			this.binary.push(data);
			return;
		}
		this.sent.push(JSON.parse(data));
	}
	addEventListener(type: string, listener: (event: unknown) => void) {
		if (!this.listeners.has(type)) this.listeners.set(type, new Set());
		this.listeners.get(type)!.add(listener);
	}
	removeEventListener(type: string, listener: (event: unknown) => void) {
		this.listeners.get(type)?.delete(listener);
	}
	emit(type: string, event: unknown) {
		for (const listener of this.listeners.get(type) ?? []) listener(event);
	}
	message(event: unknown) {
		this.emit("message", { data: JSON.stringify(event) });
	}
}
beforeEach(() => {
	vi.stubEnv("GOOGLE_API_KEY", "");
	vi.stubEnv("GEMINI_API_KEY", "");
});
const managers: TranscriptionStreams[] = [];
function setup(auth = runtime()) {
	const socket = new FakeSocket();
	const connector = vi.fn(async () => socket);
	const streams = new TranscriptionStreams(auth, connector);
	managers.push(streams);
	return { socket, connector, streams };
}
afterEach(() => {
	for (const manager of managers.splice(0)) manager.dispose();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe("transcription credentials", () => {
	it("lists available sources in auto order and applies the setting or auto fallback", async () => {
		const auth = runtime({
			"openai-codex": { auth: { apiKey: token } },
			openai: { auth: { apiKey: "key" } },
			xai: { auth: { apiKey: "key" } },
			google: { auth: { apiKey: "key" } },
		});
		const sources = ["chatgpt", "openai", "xai", "gemini"];
		expect(transcriptionStatus(auth)).toEqual({ available: true, source: "chatgpt", sources });
		expect(transcriptionStatus(auth, "gemini")).toEqual({ available: true, source: "gemini", sources });
		expect((await resolveTranscriptionAuth(auth, "gemini")).source).toBe("gemini");
		expect(transcriptionStatus(runtime(), "xai").source).toBe("openai");
		expect((await resolveTranscriptionAuth(runtime(), "xai")).source).toBe("openai");
		for (const source of ["chatgpt", "openai", "xai", "gemini"] as const) {
			expect(transcriptionStatus(auth, source).source).toBe(source);
		}
	});

	it("accepts the active xai bearer for OAuth and API keys", async () => {
		for (const oauth of [false, true]) {
			const auth = runtime({ xai: { source: oauth ? "OAuth" : "config", auth: { apiKey: "bearer" } } });
			auth.isUsingOAuth.mockReturnValue(oauth);
			expect(transcriptionStatus(auth).sources).toEqual(["xai"]);
			expect((await resolveTranscriptionAuth(auth)).headers.get("authorization")).toBe("Bearer bearer");
			expect(auth.getAuth.mock.calls).toEqual([["xai"]]);
		}
	});

	it("uses backend environment keys before google auth and rejects OAuth and bearer headers", async () => {
		const auth = runtime({ google: { auth: { apiKey: "stored" } } });
		vi.stubEnv("GOOGLE_API_KEY", " first ");
		vi.stubEnv("GEMINI_API_KEY", "second");
		expect(transcriptionStatus(runtime({}))).toEqual({ available: true, source: "gemini", sources: ["gemini"] });
		expect((await resolveTranscriptionAuth(auth)).key).toBe("first");
		expect(auth.getAuth).not.toHaveBeenCalled();
		vi.stubEnv("GOOGLE_API_KEY", "");
		expect((await resolveTranscriptionAuth(auth)).key).toBe("second");
		vi.stubEnv("GEMINI_API_KEY", "");
		expect((await resolveTranscriptionAuth(auth)).key).toBe("stored");
		const rejected: AuthResult[] = [
			{ source: "OAuth", auth: { apiKey: "secret" } },
			{ auth: { apiKey: "secret", headers: { Authorization: "Bearer secret" } } },
			{ auth: { apiKey: "secret", headers: { authorization: " bearer secret" } } },
		];
		for (const credential of rejected) {
			await expect(resolveTranscriptionAuth(runtime({ google: credential }))).rejects.toThrow(
				"supported login or API key",
			);
		}
		auth.isUsingOAuth.mockReturnValue(true);
		expect(transcriptionStatus(auth)).toEqual({ available: false, sources: [] });
	});
	it("prefers the base ChatGPT account and mirrors its auth headers and JWT account claim", async () => {
		const auth = runtime({
			"openai-codex": { auth: { apiKey: token, headers: { "x-extra": "kept", "x-removed": null } } },
			openai: { auth: { apiKey: "fallback-key" } },
			"openai-codex@abcdef": { auth: { apiKey: "alias-key" } },
		});
		expect(transcriptionStatus(auth)).toEqual({ available: true, source: "chatgpt", sources: ["chatgpt", "openai"] });
		expect(auth.getAuth).not.toHaveBeenCalled();
		const resolved = await resolveTranscriptionAuth(auth);
		expect(Object.fromEntries(resolved.headers)).toMatchObject({
			authorization: `Bearer ${token}`,
			"chatgpt-account-id": "account-1",
			originator: "pi",
			"x-extra": "kept",
			"user-agent": "pi-voice",
			"x-session-id": expect.any(String),
		});
		expect(resolved.headers.has("x-removed")).toBe(false);
		expect(auth.getAuth.mock.calls).toEqual([["openai-codex"]]);
	});

	it.each(["https://chatgpt.com/backend-api", "https://chatgpt.com/backend-api/codex/"])(
		"accepts official login base URL %s",
		async (baseUrl) => {
			const auth = runtime({ "openai-codex": { auth: { apiKey: token, baseUrl } } });
			expect((await resolveTranscriptionAuth(auth)).headers.get("chatgpt-account-id")).toBe("account-1");
		},
	);

	it("does not resolve credentials for a configured custom provider endpoint", async () => {
		const auth = runtime({ "openai-codex": { auth: { apiKey: token } } });
		auth.getProvider.mockReturnValue({ baseUrl: "https://custom.example/backend-api" } as ReturnType<
			TranscriptionRuntime["getProvider"]
		>);
		expect(transcriptionStatus(auth)).toEqual({ available: false, sources: [] });
		await expect(resolveTranscriptionAuth(auth)).rejects.toMatchObject({ code: "bad_request" });
		expect(auth.getAuth).not.toHaveBeenCalled();
	});

	it.each(["malformed", "refresh", "custom-url"])("falls back to the API key for %s login", async (reason) => {
		const auth = runtime({ "openai-codex": { auth: { apiKey: token } }, openai: { auth: { apiKey: "key" } } });
		if (reason === "malformed") auth.getAuth.mockResolvedValueOnce({ auth: { apiKey: "invalid" } });
		if (reason === "refresh") auth.getAuth.mockRejectedValueOnce(new Error("secret refresh error"));
		if (reason === "custom-url")
			auth.getAuth.mockResolvedValueOnce({ auth: { apiKey: token, baseUrl: "https://proxy.example" } });
		const resolved = await resolveTranscriptionAuth(auth);
		expect(resolved.headers.get("authorization")).toBe("Bearer key");
		expect(resolved.headers.has("chatgpt-account-id")).toBe(false);
	});

	it("rejects OAuth on openai, custom endpoints and alias-only credentials", async () => {
		for (const auth of [runtime({}), runtime({ "openai@abcdef": { auth: { apiKey: "alias" } } }), runtime()]) {
			if (auth.getProviderAuthStatus("openai").configured) auth.isUsingOAuth.mockReturnValue(true);
			expect(transcriptionStatus(auth)).toEqual({ available: false, sources: [] });
			await expect(resolveTranscriptionAuth(auth)).rejects.toMatchObject({ code: "bad_request" });
		}
		const auth = runtime({ openai: { auth: { apiKey: "key", baseUrl: "https://custom.example/v1" } } });
		await expect(resolveTranscriptionAuth(auth)).rejects.toMatchObject({ code: "bad_request" });
	});

	it("rejects custom baseUrl on xai and google while still allowing GOOGLE_API_KEY env", async () => {
		for (const [source, provider] of [
			["xai", "xai"],
			["gemini", "google"],
		] as const) {
			const auth = runtime({ [provider]: { auth: { apiKey: "key" } } });
			auth.getProvider.mockReturnValue({ baseUrl: "https://proxy.example/v1" } as ReturnType<
				TranscriptionRuntime["getProvider"]
			>);
			expect(transcriptionStatus(auth, source)).toEqual({ available: false, sources: [] });
			await expect(resolveTranscriptionAuth(auth, source)).rejects.toMatchObject({ code: "bad_request" });
		}
		const googleAuth = runtime({ google: { auth: { apiKey: "key", baseUrl: "https://proxy.example/v1beta" } } });
		await expect(resolveTranscriptionAuth(googleAuth, "gemini")).rejects.toMatchObject({ code: "bad_request" });
		vi.stubEnv("GOOGLE_API_KEY", "env-key");
		expect(transcriptionStatus(googleAuth, "gemini")).toEqual({
			available: true,
			source: "gemini",
			sources: ["gemini"],
		});
		expect((await resolveTranscriptionAuth(googleAuth, "gemini")).key).toBe("env-key");
	});
});

describe("additional streaming sources", () => {
	it("preserves sample conversion across chunks and flushes the final interval", () => {
		const pcm = Buffer.alloc(4800);
		for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE((i % 500) - 250, i);
		const input = new Pcm24To16();
		const chunked = Buffer.concat([
			input.convert(pcm.subarray(0, 2)),
			input.convert(pcm.subarray(2, 14)),
			input.convert(pcm.subarray(14)),
			input.flush(),
		]);
		expect(chunked).toEqual(new Pcm24To16().convert(pcm));
		expect(chunked.length).toBe(3200);
		const tail = new Pcm24To16();
		expect(tail.convert(Buffer.from([1, 0]))).toHaveLength(0);
		expect(tail.flush()).toHaveLength(2);
		expect(tail.flush()).toHaveLength(0);
	});

	it("reads the source setting again for each new stream", async () => {
		let selected: "auto" | "gemini" = "auto";
		const auth = runtime({ openai: { auth: { apiKey: "key" } }, google: { auth: { apiKey: "key" } } });
		const socket = new FakeSocket();
		const connector = vi.fn(async () => socket);
		const streams = new TranscriptionStreams(auth, connector, () => selected);
		managers.push(streams);
		const first = await streams.start();
		streams.cancel(first.streamId);
		selected = "gemini";
		const second = streams.start();
		await vi.waitFor(() => expect(socket.sent.some((frame) => frame.setup)).toBe(true));
		socket.message({ setupComplete: {} });
		await second;
		expect(connector.mock.calls.map((args) => (args as unknown as [string])[0])).toEqual([
			"wss://api.openai.com/v1/realtime?intent=transcription",
			expect.stringContaining("generativelanguage.googleapis.com"),
		]);
	});
	async function start(source: "xai" | "gemini") {
		const ctx = setup(runtime({ [source === "xai" ? "xai" : "google"]: { auth: { apiKey: "private-key" } } }));
		const pending = ctx.streams.start("zh");
		await vi.waitFor(() => expect(ctx.socket.listeners.has("message")).toBe(true));
		ctx.socket.message(source === "xai" ? { type: "transcript.created" } : { setupComplete: {} });
		const { streamId } = await pending;
		return { ...ctx, streamId };
	}

	it("sends binary 16k PCM and joins finalized xai segments", async () => {
		const { streams, socket, connector, streamId } = await start("xai");
		const [url, headers] = connector.mock.calls[0] as unknown as [string, Headers];
		expect(url).toBe(
			"wss://api.x.ai/v1/stt?sample_rate=16000&encoding=pcm&interim_results=true&endpointing=400&language=zh",
		);
		expect(headers.get("authorization")).toBe("Bearer private-key");
		expect(socket.sent).toEqual([]);
		streams.append(streamId, Buffer.alloc(4800).toString("base64"));
		expect(socket.binary[0]?.length).toBe(3200);
		socket.message({ type: "transcript.partial", text: "ignored", is_final: false, speech_final: false });
		socket.message({ type: "transcript.partial", text: "hello", is_final: true, speech_final: false });
		socket.message({ type: "transcript.partial", text: "world", is_final: true, speech_final: true });
		const result = streams.finish(streamId);
		expect(socket.sent.at(-1)).toEqual({ type: "audio.done" });
		socket.message({ type: "transcript.done", text: "" });
		await expect(result).resolves.toEqual({ text: "hello world" });
		expect(socket.close).toHaveBeenCalledOnce();
	});

	it("sets up gemini transcription, sends manual activity and joins final text", async () => {
		const { streams, socket, connector, streamId } = await start("gemini");
		const [url, headers] = connector.mock.calls[0] as unknown as [string, Headers];
		expect(new URL(url).pathname).toBe("/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent");
		expect(new URL(url).searchParams.get("key")).toBe("private-key");
		expect([...headers]).toEqual([]);
		expect(socket.sent[0]).toEqual({
			setup: {
				model: "models/gemini-3.5-transcribe-live",
				generationConfig: { responseModalities: ["TEXT"] },
				inputAudioTranscription: {},
				realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
			},
		});
		streams.append(streamId, Buffer.alloc(4800).toString("base64"));
		expect(socket.sent[1]).toEqual({ realtimeInput: { activityStart: {} } });
		const frame = socket.sent[2] as { realtimeInput: { audio: { data: string; mimeType: string } } };
		expect(frame.realtimeInput.audio.mimeType).toBe("audio/pcm;rate=16000");
		expect(Buffer.from(frame.realtimeInput.audio.data, "base64").length).toBe(3200);
		socket.message({ serverContent: { inputTranscription: { text: "hello" } } });
		socket.message({ serverContent: { interimInputTranscription: { text: "ignored" } } });
		const result = streams.finish(streamId);
		expect(socket.sent.at(-1)).toEqual({ realtimeInput: { activityEnd: {} } });
		socket.emit("message", {
			data: new TextEncoder().encode(JSON.stringify({ serverContent: { inputTranscription: { text: "world" } } }))
				.buffer,
		});
		await expect(result).resolves.toEqual({ text: "hello world" });
		expect(socket.close).toHaveBeenCalledOnce();
	});

	it.each(["xai", "gemini"] as const)("sanitizes %s errors and cleans up pending completion", async (source) => {
		const { streams, socket, streamId } = await start(source);
		streams.append(streamId, Buffer.alloc(4800).toString("base64"));
		const result = streams.finish(streamId);
		socket.message({ type: "error", error: { message: "private-key" } });
		await expect(result).rejects.toThrow("Voice transcription failed");
		expect(socket.close).toHaveBeenCalledOnce();
	});

	it.each(["xai", "gemini"] as const)("times out %s completion", async (source) => {
		const { streams, socket, streamId } = await start(source);
		vi.useFakeTimers();
		streams.append(streamId, Buffer.alloc(4800).toString("base64"));
		const result = expect(streams.finish(streamId)).rejects.toThrow("Voice transcription failed");
		await vi.advanceTimersByTimeAsync(10_000);
		await result;
		expect(socket.close).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("returns empty text immediately when xai finishes with no audio", async () => {
		const { streams, socket, streamId } = await start("xai");
		await expect(streams.finish(streamId)).resolves.toEqual({ text: "" });
		expect(socket.sent).toEqual([]);
		expect(socket.close).toHaveBeenCalledOnce();
	});

	it.each(["openai", "xai", "gemini"] as const)(
		"resolves empty text consistently when %s is cancelled during finish",
		async (source) => {
			const ctx =
				source === "openai"
					? await (async () => {
							const s = setup();
							const { streamId } = await s.streams.start();
							return { ...s, streamId };
						})()
					: await start(source);
			ctx.streams.append(ctx.streamId, Buffer.alloc(4800).toString("base64"));
			const result = ctx.streams.finish(ctx.streamId);
			ctx.streams.cancel(ctx.streamId);
			await expect(result).resolves.toEqual({ text: "" });
			expect(ctx.socket.close).toHaveBeenCalledOnce();
		},
	);
});

describe("connection-owned dictation streams", () => {
	it("configures PCM24k and language, appends bytes, commits and returns a trimmed transcript", async () => {
		const { streams, socket, connector } = setup();
		const { streamId } = await streams.start("zh");
		expect(connector).toHaveBeenCalledWith(
			"wss://api.openai.com/v1/realtime?intent=transcription",
			expect.any(Headers),
			expect.any(AbortSignal),
			10000,
			undefined,
		);
		expect(socket.sent[0]).toMatchObject({
			type: "session.update",
			session: {
				type: "transcription",
				audio: {
					input: {
						format: { type: "audio/pcm", rate: 24000 },
						transcription: { model: "gpt-4o-mini-transcribe", language: "zh" },
						turn_detection: null,
					},
				},
			},
		});
		const data = Buffer.alloc(4800).toString("base64");
		streams.append(streamId, data);
		expect(socket.sent[1]).toEqual({ type: "input_audio_buffer.append", audio: data });
		const result = streams.finish(streamId);
		expect(socket.sent[2]).toEqual({ type: "input_audio_buffer.commit" });
		await expect(streams.finish(streamId)).rejects.toMatchObject({ code: "bad_request" });
		expect(() => streams.append(streamId, data)).toThrow("not recording");
		socket.message({ type: "conversation.item.input_audio_transcription.completed", transcript: "  hello  " });
		await expect(result).resolves.toEqual({ text: "hello" });
		expect(socket.close).toHaveBeenCalledOnce();
		expect(() => streams.append(streamId, data)).toThrow("Unknown");
		await expect(streams.finish(streamId)).rejects.toMatchObject({ code: "not_found" });
	});

	it("returns empty text for no audio and short audio, and cancel is idempotent", async () => {
		for (const bytes of [0, 100]) {
			const { streams, socket } = setup();
			const { streamId } = await streams.start();
			streams.append(streamId, Buffer.alloc(bytes).toString("base64"));
			await expect(streams.finish(streamId)).resolves.toEqual({ text: "" });
			expect(socket.sent.some((event) => event.type === "input_audio_buffer.commit")).toBe(false);
			streams.cancel(streamId);
			streams.cancel("unknown");
		}
	});

	it("bounds and validates audio chunks and never shares streams between connections", async () => {
		const first = setup();
		const second = setup();
		const { streamId } = await first.streams.start();
		for (const data of ["!invalid", "a", "=aaa", "A".repeat(MAX_AUDIO_APPEND_LENGTH + 4)]) {
			expect(() => first.streams.append(streamId, data)).toThrow("Invalid");
		}
		expect(() => first.streams.append(streamId, Buffer.from([1, 2, 3]).toString("base64"))).toThrow(
			"Expected 16-bit PCM audio",
		);
		first.streams.append(streamId, "A".repeat(MAX_AUDIO_APPEND_LENGTH));
		expect(() => second.streams.append(streamId, "")).toThrow("Unknown");
		second.streams.cancel(streamId);
		expect(first.socket.close).not.toHaveBeenCalled();
		first.streams.dispose();
		expect(first.socket.close).toHaveBeenCalledOnce();
		await expect(first.streams.start()).rejects.toThrow("Connection closed");
	});

	it("expires streams, closes pending finishes and limits open streams", async () => {
		vi.useFakeTimers();
		const { streams, socket } = setup();
		const { streamId } = await streams.start();
		for (let i = 0; i < 3; i++) await streams.start();
		await expect(streams.start()).rejects.toThrow("Too many");
		streams.append(streamId, Buffer.alloc(4800).toString("base64"));
		const result = streams.finish(streamId);
		streams.cancel(streamId);
		await expect(result).resolves.toEqual({ text: "" });
		await vi.advanceTimersByTimeAsync(MAX_TRANSCRIPTION_LIFETIME_MS);
		expect(socket.close).toHaveBeenCalledTimes(4);
		expect(() => streams.append(streamId, "")).toThrow("Unknown");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("sanitizes provider failures and cleans up recording and finishing sockets", async () => {
		const { streams, socket } = setup();
		const { streamId } = await streams.start();
		streams.append(streamId, Buffer.alloc(4800).toString("base64"));
		const result = streams.finish(streamId);
		socket.message({ type: "error", error: { message: "secret audio or token" } });
		await expect(result).rejects.toThrow("Voice transcription failed");
		expect(socket.close).toHaveBeenCalledOnce();
		expect(() => streams.append(streamId, "")).toThrow("Unknown");
	});

	it("aborts setup on disconnect and closes a socket returned late", async () => {
		const socket = new FakeSocket();
		let resolve!: (value: FakeSocket) => void;
		const connector = vi.fn(
			() =>
				new Promise<FakeSocket>((r) => {
					resolve = r;
				}),
		);
		const streams = new TranscriptionStreams(runtime(), connector);
		managers.push(streams);
		const started = streams.start();
		await vi.waitFor(() => expect(connector).toHaveBeenCalledOnce());
		streams.dispose();
		resolve(socket);
		await expect(started).rejects.toMatchObject({ code: "not_found" });
		expect(socket.close).toHaveBeenCalledOnce();
	});

	it("cleans up no-credential and connection failures and rejects invalid language", async () => {
		const { streams, connector } = setup(runtime({}));
		await expect(streams.start()).rejects.toMatchObject({ code: "bad_request" });
		expect(connector).not.toHaveBeenCalled();
		const failure = new TranscriptionStreams(runtime(), async () => {
			throw new Error("secret");
		});
		managers.push(failure);
		await expect(failure.start()).rejects.toThrow("Could not start voice dictation");
		await expect(failure.start("invalid")).rejects.toMatchObject({ code: "bad_request" });
	});

	it("times out completion and removes the stream", async () => {
		vi.useFakeTimers();
		const { streams, socket } = setup();
		const { streamId } = await streams.start();
		streams.append(streamId, Buffer.alloc(4800).toString("base64"));
		const result = expect(streams.finish(streamId)).rejects.toThrow("Voice transcription failed");
		await vi.advanceTimersByTimeAsync(10000);
		await result;
		expect(socket.close).toHaveBeenCalledOnce();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("supports standalone OpenAI-compatible HTTP services", async () => {
		const dir = mkdtempSync(join(tmpdir(), "argon-stt-streams-"));
		try {
			const keyStore = new TranscriptionKeyStore(dir, { SILICONFLOW_API_KEY: "sf-key" });
			const fetchImpl = vi.fn<typeof fetch>(async () => {
				return new Response(JSON.stringify({ text: "你好 Argon" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			});
			expect(transcriptionStatus(runtime({}), "auto", keyStore)).toEqual({
				available: true,
				source: "siliconflow",
				sources: ["siliconflow"],
			});
			expect(
				transcriptionStatus(runtime({}), "custom", keyStore, {
					baseUrl: "http://127.0.0.1:8000/v1",
					model: "whisper-1",
				}),
			).toEqual({
				available: true,
				source: "custom",
				sources: ["siliconflow", "custom"],
			});

			const streams = new TranscriptionStreams(
				runtime({}),
				undefined,
				() => "siliconflow",
				keyStore,
				undefined,
				fetchImpl,
			);
			managers.push(streams);
			const { streamId } = await streams.start("zh");
			streams.append(streamId, Buffer.alloc(9_600).toString("base64"));
			expect(await streams.finish(streamId)).toEqual({ text: "你好 Argon" });
			expect(fetchImpl).toHaveBeenCalledOnce();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("maps standalone service failures to actionable errors", async () => {
		const dir = mkdtempSync(join(tmpdir(), "argon-stt-errors-"));
		try {
			const keyStore = new TranscriptionKeyStore(dir, { SILICONFLOW_API_KEY: "sf-key", ZHIPU_API_KEY: "zp-key" });
			let status = 401;
			const fetchImpl = vi.fn<typeof fetch>(async () => new Response("denied sf-key", { status }));
			let source: "siliconflow" | "zhipu" = "siliconflow";
			const streams = new TranscriptionStreams(runtime({}), undefined, () => source, keyStore, undefined, fetchImpl);
			managers.push(streams);
			const audio = Buffer.alloc(9_600).toString("base64");

			for (const [code, expected] of [
				[401, { code: "bad_request", message: expect.stringContaining("rejected the API key") }],
				[429, { code: "bad_request", message: expect.stringContaining("HTTP 429") }],
				[500, { code: "internal", message: "Transcription service error (HTTP 500)" }],
			] as const) {
				status = code;
				const { streamId } = await streams.start();
				streams.append(streamId, audio);
				await expect(streams.finish(streamId)).rejects.toMatchObject(expected);
			}

			source = "zhipu";
			const { streamId } = await streams.start();
			const second = Buffer.alloc(48_000).toString("base64");
			for (let i = 0; i < 30; i++) streams.append(streamId, second);
			expect(() => streams.append(streamId, audio)).toThrow(
				expect.objectContaining({ code: "bad_request", message: expect.stringContaining("at most 30 seconds") }),
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
