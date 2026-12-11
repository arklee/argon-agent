import type { LiveHttpExchange } from "@argon/shared";

const SENSITIVE_KEYS =
	/^(api_?key|authorization|proxy[-_]authorization|access_?token|refresh_?token|id_?token|bearer_?token|token|secret|client_?secret|password|x[-_]api[-_]key|cookie|set[-_]cookie)$/i;

function isLargeBinaryString(value: string): boolean {
	if (value.startsWith("data:image/") && value.length > 256) return true;
	if (value.length > 1024 && /^[A-Za-z0-9+/=_-]+$/.test(value)) return true;
	return false;
}

function sanitizeValue(value: unknown, seen: WeakSet<object>): unknown {
	if (value === null || value === undefined) return value;
	if (typeof value === "string") {
		return isLargeBinaryString(value) ? `[binary/image omitted: ${value.length} chars]` : value;
	}
	if (typeof value !== "object") return value;
	if (seen.has(value)) return "[Circular]";
	seen.add(value);
	if (Array.isArray(value)) {
		return value.map((item) => sanitizeValue(item, seen));
	}
	const out: Record<string, unknown> = {};
	for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
		// Only scalar values are secrets; objects under such keys are structure (e.g. a tool schema's `password` property).
		if (SENSITIVE_KEYS.test(key) && val !== undefined && val !== null && typeof val !== "object") {
			out[key] = "[REDACTED]";
		} else {
			out[key] = sanitizeValue(val, seen);
		}
	}
	return out;
}

function sanitizeHeaders(headers: Record<string, string>): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, val] of Object.entries(headers)) {
		out[key] = SENSITIVE_KEYS.test(key) ? "[REDACTED]" : val;
	}
	return out;
}

interface PendingExchange {
	payload: unknown;
	capturedAt: number;
	status?: number;
	responseHeaders?: Record<string, string>;
}

/**
 * In-memory bounded ring buffer of live HTTP request payloads for the current backend process.
 * Never persisted to disk; automatically cleared on session dispose or backend restart.
 */
export class LiveHttpBuffer {
	private readonly entries = new Map<string, LiveHttpExchange>();
	private pending: PendingExchange | undefined;

	constructor(
		private readonly maxEntries = 20,
		private readonly maxChars = 256_000,
	) {}

	recordRequest(payload: unknown): void {
		this.pending = {
			payload,
			capturedAt: Date.now(),
		};
	}

	recordResponse(status: number, headers: Record<string, string>): void {
		if (!this.pending) return;
		this.pending.status = status;
		this.pending.responseHeaders = sanitizeHeaders(headers);
	}

	commitToEntry(entryId: string): void {
		const current = this.pending;
		this.pending = undefined;
		if (!current || !entryId) return;

		let payloadJson = "";
		let truncated = false;
		try {
			const clean = sanitizeValue(current.payload, new WeakSet());
			payloadJson = JSON.stringify(clean, null, 2) ?? "";
		} catch {
			payloadJson = String(current.payload);
		}

		if (payloadJson.length > this.maxChars) {
			payloadJson = `${payloadJson.slice(0, this.maxChars)}\n… [truncated]`;
			truncated = true;
		}

		const exchange: LiveHttpExchange = {
			entryId,
			capturedAt: current.capturedAt,
			...(current.status !== undefined ? { status: current.status } : {}),
			...(current.responseHeaders ? { responseHeaders: current.responseHeaders } : {}),
			payloadJson,
			...(truncated ? { truncated: true } : {}),
		};

		if (this.entries.has(entryId)) this.entries.delete(entryId);
		this.entries.set(entryId, exchange);
		while (this.entries.size > this.maxEntries) {
			const oldest = this.entries.keys().next().value;
			if (oldest === undefined) break;
			this.entries.delete(oldest);
		}
	}

	has(entryId: string): boolean {
		return this.entries.has(entryId);
	}

	get(entryId: string): LiveHttpExchange | null {
		return this.entries.get(entryId) ?? null;
	}

	clear(): void {
		this.pending = undefined;
		this.entries.clear();
	}
}
