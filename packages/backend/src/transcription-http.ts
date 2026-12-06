import { Pcm24To16 } from "../vendor/realtime-transcribe/src/shared/pcm24-to-16.ts";
import { redact } from "./web-search/types.ts";

/** Bytes per second of the 24 kHz 16-bit mono PCM clients send. */
const PCM24_BYTES_PER_SECOND = 48_000;
/** Matches the stream lifetime cap in transcription.ts (10 minutes). */
export const MAX_HTTP_AUDIO_SECONDS = 10 * 60;
export const MAX_HTTP_PCM_BYTES = MAX_HTTP_AUDIO_SECONDS * PCM24_BYTES_PER_SECOND;
const MIN_16K_PCM_BYTES = 3_200;
/** Base request timeout plus extra time per minute of audio (upload and provider processing). */
const HTTP_TIMEOUT_BASE_MS = 30_000;
const HTTP_TIMEOUT_PER_MINUTE_MS = 15_000;

export function httpTimeoutMs(pcm24Bytes: number): number {
	return HTTP_TIMEOUT_BASE_MS + Math.ceil(pcm24Bytes / PCM24_BYTES_PER_SECOND / 60) * HTTP_TIMEOUT_PER_MINUTE_MS;
}

/** A failure whose message is safe and useful to show the user (no credentials, no raw response bodies). */
export class TranscriptionUserError extends Error {}

/** An HTTP error from the transcription service; `message` has the API key redacted. */
export class TranscriptionHttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

export interface OpenAiHttpDictationOptions {
	baseUrl: string;
	model: string;
	apiKey?: string;
	language?: string;
	/** Provider limit on audio length; longer recordings fail with `TranscriptionUserError`. */
	maxSeconds?: number;
	fetchImpl?: typeof fetch;
}

/** Encode signed 16-bit little-endian PCM into a 44-byte-header RIFF/WAVE buffer. */
export function encodeWav(pcm: Buffer, sampleRate = 16_000, channels = 1, bitsPerSample = 16): Buffer {
	const blockAlign = (channels * bitsPerSample) / 8;
	const byteRate = sampleRate * blockAlign;
	const header = Buffer.alloc(44);
	header.write("RIFF", 0, "ascii");
	header.writeUInt32LE(36 + pcm.byteLength, 4);
	header.write("WAVE", 8, "ascii");
	header.write("fmt ", 12, "ascii");
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20); // PCM
	header.writeUInt16LE(channels, 22);
	header.writeUInt32LE(sampleRate, 24);
	header.writeUInt32LE(byteRate, 28);
	header.writeUInt16LE(blockAlign, 32);
	header.writeUInt16LE(bitsPerSample, 34);
	header.write("data", 36, "ascii");
	header.writeUInt32LE(pcm.byteLength, 40);
	return Buffer.concat([header, pcm]);
}

function transcriptionsEndpoint(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/, "");
	return trimmed.endsWith("/audio/transcriptions") ? trimmed : `${trimmed}/audio/transcriptions`;
}

/**
 * Buffers 24 kHz PCM16 audio during recording, downsamples to 16 kHz WAV on `finish()`,
 * and POSTs to an OpenAI-compatible `/v1/audio/transcriptions` endpoint.
 */
export class OpenAiHttpDictation {
	private chunks: Buffer[] = [];
	private totalBytes = 0;
	private abortController: AbortController | undefined;
	private closed = false;

	constructor(private readonly options: OpenAiHttpDictationOptions) {}

	async start(): Promise<void> {
		this.closed = false;
	}

	append(pcm: Buffer): void {
		if (this.closed || pcm.byteLength === 0) return;
		const maxSeconds = Math.min(this.options.maxSeconds ?? MAX_HTTP_AUDIO_SECONDS, MAX_HTTP_AUDIO_SECONDS);
		if (this.totalBytes + pcm.byteLength > maxSeconds * PCM24_BYTES_PER_SECOND) {
			throw new TranscriptionUserError(`This transcription service accepts at most ${maxSeconds} seconds of audio`);
		}
		this.chunks.push(pcm);
		this.totalBytes += pcm.byteLength;
	}

	async finish(): Promise<string> {
		if (this.closed) return "";
		const pcm24 = Buffer.concat(this.chunks, this.totalBytes);
		this.chunks = [];
		this.totalBytes = 0;

		const resampler = new Pcm24To16();
		const pcm16 = Buffer.concat([resampler.convert(pcm24), resampler.flush()]);
		if (pcm16.byteLength < MIN_16K_PCM_BYTES) return "";

		const wav = encodeWav(pcm16, 16_000);
		const form = new FormData();
		form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "audio.wav");
		form.append("model", this.options.model);
		if (this.options.language) form.append("language", this.options.language);

		const timeoutMs = httpTimeoutMs(pcm24.byteLength);
		const controller = new AbortController();
		this.abortController = controller;
		const timer = setTimeout(() => controller.abort(new Error("Transcription request timed out")), timeoutMs);
		timer.unref();

		const apiKey = this.options.apiKey ?? "";
		const headers: Record<string, string> = {};
		if (apiKey) headers.authorization = `Bearer ${apiKey}`;

		const fetchFn = this.options.fetchImpl ?? fetch;
		try {
			const response = await fetchFn(transcriptionsEndpoint(this.options.baseUrl), {
				method: "POST",
				headers,
				body: form,
				signal: controller.signal,
			});
			const body = await response.text();
			if (!response.ok) {
				throw new TranscriptionHttpError(
					response.status,
					`Transcription service HTTP ${response.status}: ${body.slice(0, 500)}`,
				);
			}
			const contentType = response.headers.get("content-type") ?? "";
			if (contentType.includes("application/json") || body.trimStart().startsWith("{")) {
				const parsed = JSON.parse(body) as unknown;
				if (!parsed || typeof parsed !== "object" || typeof (parsed as { text?: unknown }).text !== "string") {
					throw new Error("Transcription service returned an invalid JSON payload");
				}
				return (parsed as { text: string }).text.trim();
			}
			return body.trim();
		} catch (error) {
			const raw = error instanceof Error ? error.message : String(error);
			const message = apiKey ? redact(raw, apiKey) : raw;
			if (error instanceof TranscriptionHttpError) throw new TranscriptionHttpError(error.status, message);
			throw new Error(message);
		} finally {
			clearTimeout(timer);
			if (this.abortController === controller) this.abortController = undefined;
		}
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.chunks = [];
		this.totalBytes = 0;
		this.abortController?.abort();
		this.abortController = undefined;
	}
}
