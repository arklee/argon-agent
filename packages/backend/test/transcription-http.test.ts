import { describe, expect, it, vi } from "vitest";
import {
	encodeWav,
	httpTimeoutMs,
	MAX_HTTP_PCM_BYTES,
	OpenAiHttpDictation,
	TranscriptionUserError,
} from "../src/transcription-http.ts";

describe("encodeWav", () => {
	it("writes a valid 44-byte RIFF/WAVE PCM header", () => {
		const pcm = Buffer.from([1, 2, 3, 4]);
		const wav = encodeWav(pcm, 16_000, 1, 16);
		expect(wav.byteLength).toBe(48);
		expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
		expect(wav.readUInt32LE(4)).toBe(40);
		expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
		expect(wav.subarray(12, 16).toString("ascii")).toBe("fmt ");
		expect(wav.readUInt32LE(16)).toBe(16);
		expect(wav.readUInt16LE(20)).toBe(1);
		expect(wav.readUInt16LE(22)).toBe(1);
		expect(wav.readUInt32LE(24)).toBe(16_000);
		expect(wav.readUInt32LE(28)).toBe(32_000);
		expect(wav.readUInt16LE(32)).toBe(2);
		expect(wav.readUInt16LE(34)).toBe(16);
		expect(wav.subarray(36, 40).toString("ascii")).toBe("data");
		expect(wav.readUInt32LE(40)).toBe(4);
		expect(wav.subarray(44)).toEqual(pcm);
	});
});

describe("OpenAiHttpDictation", () => {
	it("downsamples 24kHz PCM to 16kHz WAV, posts multipart FormData, and returns trimmed JSON text", async () => {
		let capturedUrl = "";
		let capturedAuth: string | undefined;
		let capturedModel: unknown = null;
		let capturedLang: unknown = null;
		let capturedFile: Blob | null = null;
		const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
			capturedUrl = String(input);
			capturedAuth = (init?.headers as Record<string, string>)?.authorization;
			const form = init?.body as FormData;
			capturedModel = form.get("model");
			capturedLang = form.get("language");
			capturedFile = form.get("file") as File;
			return new Response(JSON.stringify({ text: "  hello 世界  " }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		});

		const transcriber = new OpenAiHttpDictation({
			baseUrl: "https://api.siliconflow.cn/v1/",
			model: "FunAudioLLM/SenseVoiceSmall",
			apiKey: "sf-secret",
			language: "zh",
			fetchImpl,
		});
		await transcriber.start();
		// 0.2s at 24kHz mono 16-bit = 9600 bytes -> 0.2s at 16kHz = 6400 bytes (+44 header = 6444 bytes)
		transcriber.append(Buffer.alloc(9_600));
		const text = await transcriber.finish();

		expect(text).toBe("hello 世界");
		expect(capturedUrl).toBe("https://api.siliconflow.cn/v1/audio/transcriptions");
		expect(capturedAuth).toBe("Bearer sf-secret");
		expect(capturedModel).toBe("FunAudioLLM/SenseVoiceSmall");
		expect(capturedLang).toBe("zh");
		expect(capturedFile).not.toBeNull();
		expect(capturedFile!.size).toBe(6400 + 44);
	});

	it("accepts a full /audio/transcriptions URL, omits auth when key is absent, and handles plain text", async () => {
		const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
			expect(init?.headers).toEqual({});
			return new Response("plain transcript\n", { status: 200, headers: { "content-type": "text/plain" } });
		});
		const transcriber = new OpenAiHttpDictation({
			baseUrl: "http://127.0.0.1:8000/v1/audio/transcriptions",
			model: "whisper-1",
			fetchImpl,
		});
		await transcriber.start();
		transcriber.append(Buffer.alloc(9_600));
		expect(await transcriber.finish()).toBe("plain transcript");
		expect(fetchImpl).toHaveBeenCalledWith(
			"http://127.0.0.1:8000/v1/audio/transcriptions",
			expect.objectContaining({ method: "POST" }),
		);
	});

	it("returns empty string for very short audio without calling fetch", async () => {
		const fetchImpl = vi.fn<typeof fetch>();
		const transcriber = new OpenAiHttpDictation({
			baseUrl: "https://api.groq.com/openai/v1",
			model: "whisper-large-v3-turbo",
			apiKey: "gsk-secret",
			fetchImpl,
		});
		await transcriber.start();
		transcriber.append(Buffer.alloc(1_200));
		expect(await transcriber.finish()).toBe("");
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it("redacts API keys from HTTP errors and rejects oversized buffers", async () => {
		const fetchImpl = vi.fn<typeof fetch>(async () => {
			return new Response("bad key super-secret-key", { status: 401 });
		});
		const transcriber = new OpenAiHttpDictation({
			baseUrl: "https://open.bigmodel.cn/api/paas/v4",
			model: "glm-asr-2512",
			apiKey: "super-secret-key",
			fetchImpl,
		});
		await transcriber.start();
		transcriber.append(Buffer.alloc(9_600));
		await expect(transcriber.finish()).rejects.toThrow("Transcription service HTTP 401: bad key [REDACTED]");

		const overflow = new OpenAiHttpDictation({
			baseUrl: "https://open.bigmodel.cn/api/paas/v4",
			model: "glm-asr-2512",
		});
		await overflow.start();
		expect(() => overflow.append(Buffer.alloc(MAX_HTTP_PCM_BYTES + 2))).toThrow(TranscriptionUserError);

		const limited = new OpenAiHttpDictation({
			baseUrl: "https://open.bigmodel.cn/api/paas/v4",
			model: "glm-asr-2512",
			maxSeconds: 30,
		});
		await limited.start();
		limited.append(Buffer.alloc(30 * 48_000));
		expect(() => limited.append(Buffer.alloc(2))).toThrow("at most 30 seconds");
	});

	it("scales the request timeout with audio length", () => {
		expect(httpTimeoutMs(0)).toBe(30_000);
		expect(httpTimeoutMs(48_000 * 30)).toBe(45_000);
		expect(httpTimeoutMs(48_000 * 600)).toBe(180_000);
	});

	it("aborts in-flight fetch on close", async () => {
		let aborted = false;
		const fetchImpl = vi.fn<typeof fetch>(
			(_input, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => {
						aborted = true;
						reject(new Error("aborted"));
					});
				}),
		);
		const transcriber = new OpenAiHttpDictation({
			baseUrl: "https://api.siliconflow.cn/v1",
			model: "FunAudioLLM/SenseVoiceSmall",
			apiKey: "sf-key",
			fetchImpl,
		});
		await transcriber.start();
		transcriber.append(Buffer.alloc(9_600));
		const pending = expect(transcriber.finish()).rejects.toThrow("aborted");
		await Promise.resolve();
		transcriber.close();
		await pending;
		expect(aborted).toBe(true);
	});
});
