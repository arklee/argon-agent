import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
	CustomTranscriptionSettings,
	StandaloneTranscriptionSource,
	TranscriptionServiceInfo,
} from "@argon/shared";

export interface TranscriptionServiceDef {
	id: StandaloneTranscriptionSource;
	name: string;
	defaultBaseUrl?: string;
	defaultModel?: string;
	envVar: string;
	signupUrl?: string;
	keyOptional?: boolean;
	/** Provider limit on the length of one audio file, in seconds. */
	maxSeconds?: number;
}

export const TRANSCRIPTION_SERVICES: readonly TranscriptionServiceDef[] = [
	{
		id: "siliconflow",
		name: "SiliconFlow",
		defaultBaseUrl: "https://api.siliconflow.cn/v1",
		defaultModel: "FunAudioLLM/SenseVoiceSmall",
		envVar: "SILICONFLOW_API_KEY",
		signupUrl: "https://cloud.siliconflow.cn/",
	},
	{
		id: "zhipu",
		name: "Zhipu BigModel",
		defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
		defaultModel: "glm-asr-2512",
		envVar: "ZHIPU_API_KEY",
		// glm-asr accepts at most 30 s / 25 MB per file.
		maxSeconds: 30,
		signupUrl: "https://open.bigmodel.cn/",
	},
	{
		id: "groq",
		name: "Groq",
		defaultBaseUrl: "https://api.groq.com/openai/v1",
		defaultModel: "whisper-large-v3-turbo",
		envVar: "GROQ_API_KEY",
		signupUrl: "https://console.groq.com/keys",
	},
	{
		id: "custom",
		name: "Custom (OpenAI-compatible)",
		envVar: "ARGON_TRANSCRIPTION_API_KEY",
		keyOptional: true,
	},
];

export function findTranscriptionService(id: string): TranscriptionServiceDef | undefined {
	return TRANSCRIPTION_SERVICES.find((service) => service.id === id);
}

export function isValidHttpUrl(value: unknown): value is string {
	if (typeof value !== "string" || !value.trim()) return false;
	try {
		const url = new URL(value.trim());
		return url.protocol === "http:" || url.protocol === "https:";
	} catch {
		return false;
	}
}

export function isCustomTranscriptionConfigured(custom?: CustomTranscriptionSettings): boolean {
	return isValidHttpUrl(custom?.baseUrl) && Boolean(custom?.model?.trim());
}

/** Write-only API key store for standalone speech-to-text services (mirrors `WebSearchKeyStore`). */
export class TranscriptionKeyStore {
	private writes: Promise<void> = Promise.resolve();
	private readonly path: string;

	constructor(
		private readonly argonHome: string,
		private readonly env: NodeJS.ProcessEnv = process.env,
	) {
		this.path = join(argonHome, "transcription-keys.json");
	}

	private read(): Record<string, string> {
		try {
			const raw: unknown = JSON.parse(readFileSync(this.path, "utf8"));
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
			return Object.fromEntries(
				Object.entries(raw)
					.filter(([id, value]) => findTranscriptionService(id) && typeof value === "string" && value.trim())
					.map(([id, value]) => [id, (value as string).trim()]),
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				console.warn("[transcription] Unable to read transcription keys, ignoring:", error);
			}
			return {};
		}
	}

	resolve(id: string): { key: string; source: "stored" | "env" } | undefined {
		const service = findTranscriptionService(id);
		if (!service) return undefined;
		const stored = this.read()[id];
		if (stored) return { key: stored, source: "stored" };
		const key = this.env[service.envVar]?.trim();
		return key ? { key, source: "env" } : undefined;
	}

	list(custom?: CustomTranscriptionSettings): TranscriptionServiceInfo[] {
		return TRANSCRIPTION_SERVICES.map((service) => {
			const resolved = this.resolve(service.id);
			const configured = service.id === "custom" ? isCustomTranscriptionConfigured(custom) : !!resolved;
			return {
				id: service.id,
				name: service.name,
				...(service.defaultBaseUrl ? { defaultBaseUrl: service.defaultBaseUrl } : {}),
				...(service.defaultModel ? { defaultModel: service.defaultModel } : {}),
				...(service.signupUrl ? { signupUrl: service.signupUrl } : {}),
				...(service.keyOptional ? { keyOptional: true } : {}),
				...(service.maxSeconds ? { maxSeconds: service.maxSeconds } : {}),
				configured,
				...(resolved ? { keySource: resolved.source } : {}),
			};
		});
	}

	/** Callers validate `id` and `value` (see the `audio.setKey` handler). */
	set(id: string, value: string | null): Promise<void> {
		const write = this.writes.then(async () => {
			const keys = this.read();
			if (value === null) delete keys[id];
			else keys[id] = value.trim();
			await mkdir(this.argonHome, { recursive: true, mode: 0o700 });
			const temp = `${this.path}.${randomUUID()}.tmp`;
			try {
				await writeFile(temp, `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600, flag: "wx" });
				await rename(temp, this.path);
			} finally {
				await rm(temp, { force: true });
			}
		});
		this.writes = write.catch(() => {});
		return write;
	}
}

const stores = new Map<string, TranscriptionKeyStore>();
export function transcriptionKeys(argonHome: string): TranscriptionKeyStore {
	let store = stores.get(argonHome);
	if (!store) {
		store = new TranscriptionKeyStore(argonHome);
		stores.set(argonHome, store);
	}
	return store;
}
