import { randomUUID } from "node:crypto";
import type {
	ArgonSettings,
	CustomTranscriptionSettings,
	StandaloneTranscriptionSource,
	TranscriptionSource,
} from "@argon/shared";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { TranscriptionAuth } from "../vendor/realtime-transcribe/auth-types.ts";
import { CodexDictationTranscriber as DictationTranscriber } from "../vendor/realtime-transcribe/src/dictation/transcriber.ts";
import { GeminiDictation } from "../vendor/realtime-transcribe/src/gemini/dictation.ts";
import { connectWebSocket } from "../vendor/realtime-transcribe/websocket.ts";
import { XaiDictation } from "../vendor/realtime-transcribe/xai.ts";
import { createLogger } from "./log.ts";
import { RequestError } from "./request-error.ts";
import { OpenAiHttpDictation, TranscriptionHttpError, TranscriptionUserError } from "./transcription-http.ts";
import {
	findTranscriptionService,
	isCustomTranscriptionConfigured,
	type TranscriptionKeyStore,
} from "./transcription-services.ts";

const log = createLogger("transcription");

export type TranscriptionRuntime = Pick<ModelRuntime, "getProviderAuthStatus" | "getProvider" | "isUsingOAuth"> & {
	getAuth(providerId: string): ReturnType<ModelRuntime["getAuth"]>;
};
type BuiltinTranscriptionSource = "chatgpt" | "openai" | "xai" | "gemini";
export const TRANSCRIPTION_SOURCES = [
	"chatgpt",
	"openai",
	"xai",
	"gemini",
	"siliconflow",
	"zhipu",
	"groq",
	"custom",
] as const satisfies readonly TranscriptionSource[];
export type SourceSetting = NonNullable<ArgonSettings["transcriptionSource"]>;
export function isTranscriptionSource(value: unknown): value is SourceSetting {
	return value === "auto" || TRANSCRIPTION_SOURCES.some((source) => source === value);
}
function environmentKey(): string | undefined {
	return process.env.GOOGLE_API_KEY?.trim() || process.env.GEMINI_API_KEY?.trim() || undefined;
}
const PROVIDERS: Record<BuiltinTranscriptionSource, string> = {
	chatgpt: "openai-codex",
	openai: "openai",
	xai: "xai",
	gemini: "google",
};
const DEFAULT_URLS: Record<BuiltinTranscriptionSource, string> = {
	chatgpt: "https://chatgpt.com/backend-api",
	openai: "https://api.openai.com/v1",
	xai: "https://api.x.ai/v1",
	gemini: "https://generativelanguage.googleapis.com/v1beta",
};
export const MAX_AUDIO_APPEND_LENGTH = 1024 * 1024;
export const MAX_TRANSCRIPTION_LIFETIME_MS = 10 * 60 * 1000;

// pi 1.8 uses /backend-api; the upstream transcriber also accepts /backend-api/codex.
function officialUrl(source: BuiltinTranscriptionSource, value: string): boolean {
	try {
		const url = new URL(value);
		const expected = new URL(DEFAULT_URLS[source]);
		return (
			url.origin === expected.origin &&
			(source === "chatgpt"
				? /^\/backend-api(?:\/codex)?\/?$/.test(url.pathname)
				: url.pathname.replace(/\/$/, "") === expected.pathname) &&
			!url.username &&
			!url.password &&
			!url.search &&
			!url.hash
		);
	} catch {
		return false;
	}
}

function isStandaloneSource(source: TranscriptionSource): source is StandaloneTranscriptionSource {
	return source === "siliconflow" || source === "zhipu" || source === "groq" || source === "custom";
}

function eligible(
	runtime: TranscriptionRuntime,
	source: TranscriptionSource,
	keyStore?: TranscriptionKeyStore,
	custom?: CustomTranscriptionSettings,
): boolean {
	if (isStandaloneSource(source)) {
		if (!keyStore) return false;
		if (source === "custom") return isCustomTranscriptionConfigured(custom);
		return !!keyStore.resolve(source);
	}
	const provider = PROVIDERS[source];
	if (source === "gemini" && environmentKey()) return true;
	const status = runtime.getProviderAuthStatus(provider);
	const isOfficial = officialUrl(source, runtime.getProvider(provider)?.baseUrl ?? DEFAULT_URLS[source]);
	if (source === "gemini") return status.configured && !runtime.isUsingOAuth(provider) && isOfficial;
	if (source === "xai") return status.configured && isOfficial;
	return status.configured && (source !== "openai" || !runtime.isUsingOAuth(provider)) && isOfficial;
}

/** Cheap snapshot; OAuth refresh and secret resolution happen only when recording starts. */
export function transcriptionStatus(
	runtime: TranscriptionRuntime,
	setting: SourceSetting = "auto",
	keyStore?: TranscriptionKeyStore,
	custom?: CustomTranscriptionSettings,
): {
	available: boolean;
	source?: TranscriptionSource;
	sources: TranscriptionSource[];
} {
	const sources = TRANSCRIPTION_SOURCES.filter((source) => eligible(runtime, source, keyStore, custom));
	const source = setting !== "auto" && sources.includes(setting) ? setting : sources[0];
	return source ? { available: true, source, sources } : { available: false, sources };
}

type ResolvedAuth = TranscriptionAuth & {
	source: TranscriptionSource;
	key?: string;
	http?: { baseUrl: string; model: string; apiKey?: string; maxSeconds?: number };
};

export async function resolveTranscriptionAuth(
	runtime: TranscriptionRuntime,
	setting: SourceSetting = "auto",
	keyStore?: TranscriptionKeyStore,
	custom?: CustomTranscriptionSettings,
): Promise<ResolvedAuth> {
	const { source: preferred, sources } = transcriptionStatus(runtime, setting, keyStore, custom);
	const ordered = preferred ? [preferred, ...sources.filter((source) => source !== preferred)] : [];
	for (const source of ordered) {
		try {
			if (!eligible(runtime, source, keyStore, custom)) continue;
			if (isStandaloneSource(source)) {
				const def = findTranscriptionService(source);
				if (!def) continue;
				const apiKey = keyStore?.resolve(source)?.key;
				if (source === "custom") {
					const baseUrl = custom?.baseUrl?.trim();
					const model = custom?.model?.trim();
					if (!baseUrl || !model) continue;
					return {
						source,
						headers: new Headers(),
						officialCodex: false,
						http: { baseUrl, model, ...(apiKey ? { apiKey } : {}) },
					};
				}
				if (!apiKey || !def.defaultBaseUrl || !def.defaultModel) continue;
				return {
					source,
					headers: new Headers(),
					officialCodex: false,
					http: {
						baseUrl: def.defaultBaseUrl,
						model: def.defaultModel,
						apiKey,
						...(def.maxSeconds ? { maxSeconds: def.maxSeconds } : {}),
					},
				};
			}
			if (source === "gemini" && environmentKey())
				return { source, key: environmentKey(), headers: new Headers(), officialCodex: false };
			// ModelRegistry.getProviderAuth delegates to ModelRuntime.getAuth in pi 1.8.0.
			// Deliberately use the base provider, never a pool or account alias.
			const resolved = await runtime.getAuth(PROVIDERS[source]);
			const token = resolved?.auth.apiKey;
			const baseUrl = resolved?.auth.baseUrl ?? runtime.getProvider(PROVIDERS[source])?.baseUrl ?? DEFAULT_URLS[source];
			if (!officialUrl(source, baseUrl)) continue;
			if (source === "gemini") {
				if (
					!token?.trim() ||
					resolved?.source === "OAuth" ||
					runtime.isUsingOAuth("google") ||
					Object.entries(resolved?.auth.headers ?? {}).some(
						([name, value]) => name.toLowerCase() === "authorization" && /^bearer\s/i.test(value?.trim() ?? ""),
					)
				)
					continue;
				return { source, key: token.trim(), headers: new Headers(), officialCodex: false };
			}
			if (source === "xai") {
				if (!token) continue;
				return { source, headers: new Headers({ authorization: `Bearer ${token}` }), officialCodex: false };
			}
			if (!resolved || !token) continue;
			const headers = new Headers();
			for (const [name, value] of Object.entries(resolved.auth.headers ?? {})) {
				if (value !== null) headers.set(name, value);
			}
			headers.set("authorization", `Bearer ${token}`);
			if (source === "chatgpt") {
				const parts = token.split(".");
				if (parts.length !== 3) continue;
				const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
				const accountId = payload?.["https://api.openai.com/auth"]?.chatgpt_account_id;
				if (typeof accountId !== "string" || !accountId) continue;
				headers.set("chatgpt-account-id", accountId);
				headers.set("originator", "pi");
				headers.set("x-session-id", randomUUID());
				headers.set("user-agent", "pi-voice");
			}
			return { source, headers, officialCodex: true };
		} catch {
			// Try the API key if the login cannot refresh or its account claim is invalid.
			// Do not expose auth errors: they can contain secrets.
		}
	}
	throw new RequestError("bad_request", "Voice dictation requires a supported login or API key");
}

interface TranscriptionAdapter {
	start(): Promise<void>;
	append(pcm: Buffer): void;
	finish(): Promise<string>;
	close(): void | Promise<void>;
}

function createAdapter(
	auth: ResolvedAuth,
	language: string | undefined,
	connector: typeof connectWebSocket,
	onError: () => void,
	fetchImpl?: typeof fetch,
): TranscriptionAdapter {
	if (auth.http) {
		return new OpenAiHttpDictation({
			baseUrl: auth.http.baseUrl,
			model: auth.http.model,
			apiKey: auth.http.apiKey,
			maxSeconds: auth.http.maxSeconds,
			language,
			fetchImpl,
		});
	}
	if (auth.source === "xai") return new XaiDictation(auth.headers, language, onError, connector);
	if (auth.source === "gemini") {
		// Construct on start so cancellation always has an owning stream.
		let transcriber: GeminiDictation;
		return {
			async start() {
				transcriber = new GeminiDictation({ key: auth.key!, onPartial: () => {}, onError, connector });
				await transcriber.ready;
			},
			append: (pcm) => transcriber.appendAudio(pcm),
			finish: () => transcriber.finish(),
			close: () => transcriber?.close(),
		};
	}
	const transcriber = new DictationTranscriber({ onError, onStatus: () => {} }, connector);
	return {
		start: () => transcriber.start(auth, language),
		append: (pcm) => transcriber.append(pcm),
		finish: async () => (await transcriber.finish()) ?? "",
		close: () => transcriber.close(),
	};
}

type Stream = {
	source?: TranscriptionSource;
	transcriber?: TranscriptionAdapter;
	timer: ReturnType<typeof setTimeout>;
	state: "starting" | "recording" | "finishing";
	cancelled?: boolean;
};

// HTTP transcribers redact the API key from their messages before throwing.
function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function finishError(error: unknown): RequestError {
	if (error instanceof TranscriptionHttpError) {
		if (error.status === 401 || error.status === 403)
			return new RequestError("bad_request", `Transcription service rejected the API key (HTTP ${error.status})`);
		if (error.status === 429)
			return new RequestError("bad_request", "Transcription service rate limit or quota exceeded (HTTP 429)");
		return new RequestError("internal", `Transcription service error (HTTP ${error.status})`);
	}
	if (error instanceof TranscriptionUserError) return new RequestError("bad_request", error.message);
	return new RequestError("internal", "Voice transcription failed");
}

/** One instance per connection; no stream or credential survives disconnect. */
export class TranscriptionStreams {
	private readonly streams = new Map<string, Stream>();
	private disposed = false;
	constructor(
		private readonly runtime: TranscriptionRuntime,
		private readonly connector: typeof connectWebSocket = connectWebSocket,
		private readonly getSource: () => SourceSetting = () => "auto",
		private readonly keyStore?: TranscriptionKeyStore,
		private readonly getCustom?: () => CustomTranscriptionSettings | undefined,
		private readonly fetchImpl?: typeof fetch,
	) {}

	async start(language?: string): Promise<{ streamId: string }> {
		if (language !== undefined && (typeof language !== "string" || !/^[a-z]{2}$/i.test(language)))
			throw new RequestError("bad_request", "Expected an ISO-639-1 language hint");
		if (this.disposed) throw new RequestError("bad_request", "Connection closed");
		if (this.streams.size >= 4) throw new RequestError("bad_request", "Too many dictation streams");
		const streamId = randomUUID();
		const timer = setTimeout(() => this.cancel(streamId), MAX_TRANSCRIPTION_LIFETIME_MS);
		timer.unref();
		const stream: Stream = { timer, state: "starting" };
		this.streams.set(streamId, stream);
		try {
			const auth = await resolveTranscriptionAuth(this.runtime, this.getSource(), this.keyStore, this.getCustom?.());
			this.require(streamId);
			stream.source = auth.source;
			stream.transcriber = createAdapter(
				auth,
				language,
				this.connector,
				() => this.cancel(streamId, true),
				this.fetchImpl,
			);
			await stream.transcriber.start();
			this.require(streamId);
			stream.state = "recording";
			return { streamId };
		} catch (error) {
			const cancelled = stream.cancelled;
			const source = stream.source;
			this.cancel(streamId);
			if (error instanceof RequestError) throw error;
			if (!cancelled) log.warn("transcription failed", { source, stage: "start" });
			throw new RequestError("internal", "Could not start voice dictation");
		}
	}

	append(streamId: string, data: string): void {
		const stream = this.require(streamId);
		if (stream.state !== "recording") throw new RequestError("bad_request", "Dictation stream is not recording");
		if (
			typeof data !== "string" ||
			data.length > MAX_AUDIO_APPEND_LENGTH ||
			data.length % 4 !== 0 ||
			!/^[A-Za-z0-9+/]*={0,2}$/.test(data)
		)
			throw new RequestError("bad_request", "Invalid or oversized base64 audio chunk");
		const pcm = Buffer.from(data, "base64");
		if (pcm.byteLength % 2 !== 0) throw new RequestError("bad_request", "Expected 16-bit PCM audio");
		try {
			stream.transcriber!.append(pcm);
		} catch (error) {
			const cancelled = stream.cancelled;
			this.cancel(streamId);
			if (!cancelled)
				log.warn("transcription failed", { source: stream.source, stage: "append", error: errorMessage(error) });
			if (error instanceof TranscriptionUserError) throw new RequestError("bad_request", error.message);
			throw new RequestError("internal", "Could not append dictation audio");
		}
	}

	async finish(streamId: string): Promise<{ text: string }> {
		const stream = this.require(streamId);
		if (stream.state !== "recording") throw new RequestError("bad_request", "Dictation stream is not recording");
		stream.state = "finishing";
		try {
			return { text: (await stream.transcriber!.finish()) ?? "" };
		} catch (error) {
			if (stream.cancelled) return { text: "" };
			log.warn("transcription failed", { source: stream.source, stage: "finish", error: errorMessage(error) });
			throw finishError(error);
		} finally {
			this.cancel(streamId);
		}
	}

	cancel(streamId: string, fromError = false): void {
		const stream = this.streams.get(streamId);
		if (!stream) return;
		if (!fromError) stream.cancelled = true;
		this.streams.delete(streamId);
		clearTimeout(stream.timer);
		void stream.transcriber?.close();
	}

	dispose(): void {
		this.disposed = true;
		for (const streamId of this.streams.keys()) this.cancel(streamId);
	}

	private require(streamId: string): Stream {
		const stream = this.streams.get(streamId);
		if (!stream) throw new RequestError("not_found", "Unknown dictation stream");
		return stream;
	}
}
