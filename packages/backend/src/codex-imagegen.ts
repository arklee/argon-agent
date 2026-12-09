/** D18: keep the vendored factory intact; drop its upstream TUI menu in favor of Argon settings. */
import type { ImageGenProvider } from "@argon/shared";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createImagegenExtension as createUpstreamImagegenExtension } from "../vendor/codex-imagegen/src/codex-imagegen.ts";
import {
	AUTH_TIMEOUT_MS,
	generateImageRequest,
	HEADERS_TIMEOUT_MS,
	type ImageAuthRegistry,
	MAX_PROMPT_CHARS,
	MAX_RESPONSE_BYTES,
	REQUEST_TIMEOUT_MS,
} from "../vendor/codex-imagegen/src/image-client.ts";
import { setImagegenSettingsSource } from "../vendor/codex-imagegen/src/settings.ts";
import type { ArgonSettingsStore } from "./settings.ts";

const CODEX_PROVIDER = "openai-codex";
const OPENAI_PROVIDER = "openai";
const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_IMAGE_MODEL = "gpt-image-2";
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;

const OPENAI_AUTH_ERROR = "Cannot resolve OpenAI API key. Configure an OpenAI API key in Argon settings and try again.";
const NO_IMAGE_AUTH_ERROR =
	"Image generation requires OpenAI Codex OAuth (openai-codex) or an OpenAI API key (openai). Sign in or configure an API key in Argon settings and try again.";
const CANCELLED = "Image generation cancelled. The server may still consume quota.";
const INVALID_RESPONSE = "The image endpoint returned invalid image JSON. No automatic retry was made.";
const REQUEST_TIMEOUT_ERROR =
	"Image generation timed out. No automatic retry was made; the server may still consume quota.";

type ImageRequest = { prompt: string; transparentBackground: boolean };
type RequestOptions = {
	signal: AbortSignal;
	isCurrent?: () => boolean;
	fetch?: typeof globalThis.fetch;
};

class ImageClientError extends Error {}

function fail(message: string): never {
	throw new ImageClientError(message);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCanonicalCodexBaseUrl(value: unknown): boolean {
	return (
		value === "https://chatgpt.com/backend-api" ||
		value === "https://chatgpt.com/backend-api/" ||
		value === "https://chatgpt.com/backend-api/codex" ||
		value === "https://chatgpt.com/backend-api/codex/"
	);
}

export function hasCodexOAuth(registry: ImageAuthRegistry): boolean {
	const model = registry.getAll().find((candidate) => candidate.provider === CODEX_PROVIDER);
	const provider = registry.getProvider(CODEX_PROVIDER);
	if (!model || !provider || provider.id !== CODEX_PROVIDER) return false;
	const status = registry.getProviderAuthStatus(CODEX_PROVIDER);
	if (!status.configured) return false;
	if (!registry.isUsingOAuth(model) || !provider.auth.oauth) return false;
	return isCanonicalCodexBaseUrl(provider.baseUrl) && isCanonicalCodexBaseUrl(model.baseUrl);
}

function hasOpenAiApiKey(registry: ImageAuthRegistry): boolean {
	return Boolean(registry.getProviderAuthStatus(OPENAI_PROVIDER).configured);
}

export function imagegenAvailable(
	settings: Pick<ArgonSettingsStore, "get">,
	registry: ImageAuthRegistry | undefined,
): boolean {
	if (!registry) return false;
	const provider = settings.get().imageGen?.provider ?? "auto";
	return (
		(provider !== "openai" && hasCodexOAuth(registry)) || (provider !== "openai-codex" && hasOpenAiApiKey(registry))
	);
}

function cancelBody(response: Response): void {
	try {
		void response.body?.cancel().catch(() => undefined);
	} catch {
		// Cleanup cannot expose transport errors or replace the original failure.
	}
}

function openAiStatusError(status: number): never {
	if (status === 401)
		fail("OpenAI image authentication was rejected (401). Check your OpenAI API key in Argon settings.");
	if (status === 403) fail("Image access was denied (403). Check account entitlement and organization policy.");
	if (status === 429)
		fail("The image quota or rate limit was reached (429). Check your account limits before trying again.");
	if (status >= 300 && status < 400) fail("The image endpoint returned a redirect. Redirects are not allowed.");
	fail(
		"The image endpoint rejected the request. Check service availability before trying again; no automatic retry was made.",
	);
}

/** Generate an image via the OpenAI Images API using the configured `openai` provider API key. */
export async function generateOpenAiImageRequest(
	registry: ImageAuthRegistry,
	request: ImageRequest,
	options: RequestOptions & { model?: string },
): Promise<{ base64: string; requestId?: string }> {
	const controller = new AbortController();
	const abort = (message: string) => {
		if (!controller.signal.aborted) controller.abort(new ImageClientError(message));
	};
	const onAbort = () => abort(CANCELLED);
	options.signal.addEventListener("abort", onAbort, { once: true });
	const expiresAt = Date.now() + REQUEST_TIMEOUT_MS;
	const totalTimer = setTimeout(() => abort(REQUEST_TIMEOUT_ERROR), REQUEST_TIMEOUT_MS);
	let response: Response | undefined;
	let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

	const checkCurrent = () => {
		if (options.signal.aborted || options.isCurrent?.() === false) abort(CANCELLED);
		if (Date.now() >= expiresAt) abort(REQUEST_TIMEOUT_ERROR);
		if (controller.signal.aborted) throw controller.signal.reason;
	};
	const wait = <T>(promise: Promise<T>): Promise<T> =>
		new Promise<T>((resolve, reject) => {
			const signal = controller.signal;
			const aborted = () => {
				signal.removeEventListener("abort", aborted);
				reject(signal.reason);
			};
			signal.addEventListener("abort", aborted, { once: true });
			if (signal.aborted) aborted();
			promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
		});
	const deadline = async <T>(promise: Promise<T>, ms: number, message: string): Promise<T> => {
		const timer = setTimeout(() => abort(message), ms);
		try {
			return await wait(promise);
		} finally {
			clearTimeout(timer);
		}
	};

	try {
		checkCurrent();
		const { prompt, transparentBackground } = request;
		if (typeof prompt !== "string" || !prompt.trim() || prompt.length > MAX_PROMPT_CHARS) {
			fail("The image prompt must contain 1 to 32,000 characters and cannot be blank.");
		}
		if (typeof transparentBackground !== "boolean") fail("The background choice must be a boolean.");
		if (!hasOpenAiApiKey(registry)) fail(OPENAI_AUTH_ERROR);

		let resolved: Awaited<ReturnType<ImageAuthRegistry["getProviderAuth"]>>;
		try {
			resolved = await deadline(
				registry.getProviderAuth(OPENAI_PROVIDER),
				AUTH_TIMEOUT_MS,
				"OpenAI authentication timed out. Check your API key in Argon settings and try again.",
			);
		} catch {
			checkCurrent();
			fail(OPENAI_AUTH_ERROR);
		}
		checkCurrent();

		const apiKey = resolved?.auth.apiKey;
		if (!resolved || typeof apiKey !== "string" || !apiKey.trim()) {
			return fail(OPENAI_AUTH_ERROR);
		}
		const baseUrl = resolved.auth.baseUrl ?? registry.getProvider(OPENAI_PROVIDER)?.baseUrl ?? OPENAI_DEFAULT_BASE_URL;
		const endpoint = `${baseUrl.replace(/\/+$/, "")}/images/generations`;

		const pending = (options.fetch ?? globalThis.fetch)(endpoint, {
			method: "POST",
			redirect: "error",
			signal: controller.signal,
			headers: {
				...resolved.auth.headers,
				"Content-Type": "application/json",
				Authorization: `Bearer ${apiKey}`,
			},
			body: JSON.stringify({
				prompt,
				background: transparentBackground ? "transparent" : "opaque",
				model: options.model?.trim() || DEFAULT_IMAGE_MODEL,
				quality: "auto",
				size: "auto",
			}),
		});
		void pending.then(
			(late) => {
				if (controller.signal.aborted) cancelBody(late);
			},
			() => undefined,
		);
		response = await deadline(
			pending,
			HEADERS_TIMEOUT_MS,
			"The image endpoint response headers timed out. No automatic retry was made.",
		);
		checkCurrent();
		if (response.redirected) fail("The image endpoint returned a redirect. Redirects are not allowed.");
		if (!response.ok) openAiStatusError(response.status);
		if (response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
			fail(INVALID_RESPONSE);
		}
		const length = response.headers.get("content-length");
		if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) {
			fail("The image response exceeds the size limit.");
		}
		if (!response.body) fail(INVALID_RESPONSE);
		reader = response.body.getReader();
		let body = Buffer.allocUnsafe(64 * 1024);
		let bytes = 0;
		for (;;) {
			const chunk = await wait(reader.read());
			checkCurrent();
			if (chunk.done) break;
			const nextSize = bytes + chunk.value.byteLength;
			if (nextSize > MAX_RESPONSE_BYTES) fail("The image response exceeds the size limit.");
			if (nextSize > body.byteLength) {
				const next = Buffer.allocUnsafe(Math.min(MAX_RESPONSE_BYTES, Math.max(nextSize, body.byteLength * 2)));
				body.copy(next, 0, 0, bytes);
				body = next;
			}
			body.set(chunk.value, bytes);
			bytes = nextSize;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(0, bytes)));
		} catch {
			fail(INVALID_RESPONSE);
		}
		checkCurrent();
		if (!isObject(parsed) || !Array.isArray(parsed.data) || parsed.data.length !== 1) fail(INVALID_RESPONSE);
		const image: unknown = parsed.data[0];
		if (!isObject(image) || typeof image.b64_json !== "string" || !image.b64_json.trim()) fail(INVALID_RESPONSE);
		const base64 = image.b64_json;
		const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
		if (base64.length > MAX_BASE64_CHARS || Math.floor((base64.length * 3) / 4) - padding > MAX_IMAGE_BYTES) {
			fail("The generated image exceeds the size limit.");
		}
		const requestId = response.headers.get("x-request-id") ?? response.headers.get("x-codex-imagegen-request-id");
		return {
			base64,
			...(requestId && /^[A-Za-z0-9_-]{1,128}$/.test(requestId) ? { requestId } : {}),
		};
	} catch (error) {
		if (controller.signal.aborted) throw controller.signal.reason;
		if (error instanceof ImageClientError) throw error;
		return fail(
			"Image generation failed. Check OpenAI authentication and network access; no automatic retry was made.",
		);
	} finally {
		clearTimeout(totalTimer);
		options.signal.removeEventListener("abort", onAbort);
		if (reader) {
			try {
				void reader.cancel().catch(() => undefined);
				reader.releaseLock();
			} catch {
				// Cleanup is best effort and must not disclose transport errors.
			}
		} else if (response) {
			cancelBody(response);
		}
	}
}

/** Route image generation to Codex OAuth (`openai-codex`) or OpenAI API key (`openai`). */
export async function generateImageWithFallback(
	registry: ImageAuthRegistry,
	request: ImageRequest,
	options: RequestOptions & { preferProvider?: string; provider?: ImageGenProvider; model?: string },
): Promise<{ base64: string; requestId?: string }> {
	if (options.provider === CODEX_PROVIDER) {
		if (hasCodexOAuth(registry)) return generateImageRequest(registry, request, options);
		fail(
			"Codex OAuth (openai-codex) is not configured. Sign in to openai-codex in Argon settings or switch image generation provider.",
		);
	}
	if (options.provider === OPENAI_PROVIDER) {
		return generateOpenAiImageRequest(registry, request, options);
	}
	if (options.preferProvider === OPENAI_PROVIDER) {
		if (hasOpenAiApiKey(registry)) return generateOpenAiImageRequest(registry, request, options);
		if (hasCodexOAuth(registry)) return generateImageRequest(registry, request, options);
	} else {
		if (hasCodexOAuth(registry)) return generateImageRequest(registry, request, options);
		if (hasOpenAiApiKey(registry)) return generateOpenAiImageRequest(registry, request, options);
	}
	fail(NO_IMAGE_AUTH_ERROR);
}

type Settings = Pick<ArgonSettingsStore, "get">;
export function createImagegenExtension(
	settings: Settings,
	featureEnabled: (id: string) => boolean = () => false,
): ExtensionFactory {
	setImagegenSettingsSource(() => ({
		// Policy is per session; upstream must not add a second live settings guard.
		toolEnabled: true,
		transparentBackground: false,
	}));
	return async (pi) => {
		let registered = false;
		let preferredProvider: string | undefined;
		const upstreamFactory = createUpstreamImagegenExtension({
			request: (registry, request, options) => {
				const imageGen = settings.get().imageGen;
				return generateImageWithFallback(registry, request, {
					...options,
					preferProvider: preferredProvider,
					provider: imageGen?.provider,
					model: imageGen?.model,
				});
			},
		});
		const registerTool: ExtensionAPI["registerTool"] = (tool) => {
			if (tool.name !== "codex_imagegen") return pi.registerTool(tool);
			// Upstream re-registers to change exposure during session_start; keep our fixed declaration.
			if (registered) return;
			registered = true;
			pi.registerTool({
				...tool,
				exposure: "direct",
				defaultActive: false,
				async execute(id, args, signal, update, ctx) {
					if (!featureEnabled("codex-imagegen"))
						throw new Error("Image generation is disabled for this model in Argon settings.");
					const prevPreferredProvider = preferredProvider;
					preferredProvider = ctx?.model?.provider;
					try {
						return await tool.execute(id, args, signal, update, ctx);
					} finally {
						preferredProvider = prevPreferredProvider;
					}
				},
			});
		};
		const registerCommand: ExtensionAPI["registerCommand"] = (name, options) => {
			if (name !== "codex-imagegen") pi.registerCommand(name, options);
		};
		await upstreamFactory(
			new Proxy(pi, {
				get(target, key, receiver) {
					if (key === "registerTool") return registerTool;
					if (key === "registerCommand") return registerCommand;
					return Reflect.get(target, key, receiver);
				},
			}),
		);
	};
}
