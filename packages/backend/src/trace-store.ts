import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { EntryTrace, TraceContextMessage, TraceSizeBreakdown, TraceToolSummary, UsageInfo } from "@argon/shared";
import { createLogger } from "./log.ts";

const log = createLogger("trace");

const MAX_PAYLOAD_CHARS = 512_000;
const MAX_FULL_TEXT_CHARS = 16_000;
const MAX_PREVIEW_CHARS = 160;

const SENSITIVE_KEYS =
	/^(api_?key|authorization|access_?token|refresh_?token|id_?token|bearer_?token|token|secret|client_?secret|password|x[-_]api[-_]key|proxy[-_]authorization)$/i;

const SENSITIVE_HEADERS = new Set(["authorization", "set-cookie", "cookie", "x-api-key", "proxy-authorization"]);

export interface RawTraceCapture {
	contextMessages?: unknown[];
	payload?: unknown;
	status?: number;
	responseHeaders?: Record<string, string>;
	timestamp?: number;
}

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
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		if (SENSITIVE_KEYS.test(k) && v !== undefined) {
			out[k] = "[REDACTED]";
		} else {
			out[k] = sanitizeValue(v, seen);
		}
	}
	return out;
}

export function sanitizePayload(payload: unknown): { json: string; truncated: boolean } {
	if (payload === undefined) return { json: "", truncated: false };
	const clean = sanitizeValue(payload, new WeakSet());
	let json: string;
	try {
		json = JSON.stringify(clean, null, 2) ?? "";
	} catch {
		json = String(clean);
	}
	if (json.length <= MAX_PAYLOAD_CHARS) return { json, truncated: false };
	return { json: json.slice(0, MAX_PAYLOAD_CHARS), truncated: true };
}

export function sanitizeHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
	if (!headers) return undefined;
	const out: Record<string, string> = {};
	let count = 0;
	for (const [k, v] of Object.entries(headers)) {
		if (SENSITIVE_HEADERS.has(k.toLowerCase())) continue;
		out[k] = v;
		count++;
	}
	return count > 0 ? out : undefined;
}

function compactPreview(text: string, fallback: string): string {
	const clean = text.replace(/\s+/g, " ").trim();
	if (!clean) return fallback;
	if (clean.length <= MAX_PREVIEW_CHARS) return clean;
	return `${clean.slice(0, MAX_PREVIEW_CHARS - 1)}…`;
}

function capText(text: string): string | undefined {
	const trimmed = text.trim();
	if (!trimmed) return undefined;
	if (trimmed.length <= MAX_FULL_TEXT_CHARS) return trimmed;
	return `${trimmed.slice(0, MAX_FULL_TEXT_CHARS)}\n… [truncated]`;
}

function extractMessageContent(message: Record<string, unknown>): {
	text: string;
	rawChars: number;
	toolNames: string[];
} {
	const content = message.content ?? message.parts;
	if (typeof content === "string") {
		return { text: content, rawChars: content.length, toolNames: [] };
	}
	if (!Array.isArray(content)) {
		// Handle Responses API function_call / function_call_output items if present.
		if (typeof message.name === "string" && typeof message.arguments === "string") {
			const text = `${message.name}(${message.arguments})`;
			return { text, rawChars: text.length, toolNames: [message.name] };
		}
		if (typeof message.output === "string") {
			return { text: message.output, rawChars: message.output.length, toolNames: [] };
		}
		return { text: "", rawChars: 0, toolNames: [] };
	}

	const texts: string[] = [];
	const toolNames: string[] = [];
	let rawChars = 0;

	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const p = part as Record<string, unknown>;
		const type = typeof p.type === "string" ? p.type : "";
		if ((!type || type === "text" || type === "input_text" || type === "output_text") && typeof p.text === "string") {
			texts.push(p.text);
			rawChars += p.text.length;
		} else if (type === "thinking" && typeof p.thinking === "string") {
			texts.push(`[thinking] ${p.thinking}`);
			rawChars += p.thinking.length;
		} else if (type === "toolCall" || type === "tool_use") {
			const name = typeof p.name === "string" ? p.name : "tool";
			toolNames.push(name);
			const args = p.arguments ?? p.input;
			const argsText = args !== undefined ? JSON.stringify(args) : "";
			rawChars += name.length + argsText.length;
			texts.push(`[tool_call ${name}] ${argsText}`);
		} else if (type === "tool_result") {
			const nested = extractMessageContent(p);
			rawChars += nested.rawChars;
			if (nested.text) texts.push(nested.text);
		} else if (type === "image" || type === "image_url") {
			texts.push("[image]");
			rawChars += 100;
		}
	}

	return { text: texts.join("\n"), rawChars, toolNames };
}

function extractSystemFromMessages(messages: unknown[] | undefined): string | undefined {
	if (!Array.isArray(messages)) return undefined;
	const sysTexts: string[] = [];
	for (const raw of messages) {
		if (!raw || typeof raw !== "object") continue;
		const msg = raw as Record<string, unknown>;
		if (msg.role !== "system" && msg.role !== "developer") continue;
		const { text } = extractMessageContent(msg);
		if (text.trim()) sysTexts.push(text.trim());
	}
	return sysTexts.length > 0 ? sysTexts.join("\n\n") : undefined;
}

function extractSystemPrompt(
	contextMessages: unknown[] | undefined,
	payloadObj: Record<string, unknown> | undefined,
): string | undefined {
	const fromContext = extractSystemFromMessages(contextMessages);
	if (fromContext) return fromContext;
	if (!payloadObj) return undefined;
	if (typeof payloadObj.instructions === "string" && payloadObj.instructions.trim()) {
		return payloadObj.instructions.trim();
	}
	if (typeof payloadObj.system === "string" && payloadObj.system.trim()) {
		return payloadObj.system.trim();
	}
	if (Array.isArray(payloadObj.system)) {
		const texts = payloadObj.system
			.map((block) =>
				block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string"
					? (block as { text: string }).text
					: "",
			)
			.filter(Boolean);
		if (texts.length > 0) return texts.join("\n\n");
	}
	const sysInstruction = payloadObj.systemInstruction ?? payloadObj.system_instruction;
	if (typeof sysInstruction === "string" && sysInstruction.trim()) {
		return sysInstruction.trim();
	}
	if (sysInstruction && typeof sysInstruction === "object" && !Array.isArray(sysInstruction)) {
		const { text } = extractMessageContent(sysInstruction as Record<string, unknown>);
		if (text.trim()) return text.trim();
	}
	const fromPayloadMessages = extractSystemFromMessages(
		Array.isArray(payloadObj.messages)
			? payloadObj.messages
			: Array.isArray(payloadObj.input)
				? payloadObj.input
				: undefined,
	);
	if (fromPayloadMessages) return fromPayloadMessages;
	return undefined;
}

/** Tool definitions of a request: top-level `tools`, plus Codex Responses `additional_tools` items in `input`. */
function payloadToolDefinitions(payloadObj: Record<string, unknown>): unknown[] {
	const defs: unknown[] = Array.isArray(payloadObj.tools) ? [...payloadObj.tools] : [];
	if (Array.isArray(payloadObj.input)) {
		for (const item of payloadObj.input) {
			if (!item || typeof item !== "object") continue;
			const entry = item as Record<string, unknown>;
			if (entry.type === "additional_tools" && Array.isArray(entry.tools)) defs.push(...entry.tools);
		}
	}
	return defs;
}

function extractTools(payloadObj: Record<string, unknown> | undefined): TraceToolSummary[] {
	if (!payloadObj) return [];
	const out: TraceToolSummary[] = [];
	for (const raw of payloadToolDefinitions(payloadObj)) {
		if (!raw || typeof raw !== "object") continue;
		const item = raw as Record<string, unknown>;
		if (Array.isArray(item.functionDeclarations)) {
			for (const decl of item.functionDeclarations) {
				if (!decl || typeof decl !== "object") continue;
				const d = decl as Record<string, unknown>;
				if (typeof d.name !== "string") continue;
				const parametersJson = capText(JSON.stringify(d.parameters ?? d.parametersJsonSchema, null, 2) ?? "");
				out.push({
					name: d.name,
					...(parametersJson ? { parametersJson } : {}),
					...(typeof d.description === "string" ? { description: d.description } : {}),
					schemaChars: JSON.stringify(d).length,
				});
			}
			continue;
		}
		const fn =
			item.type === "function" && item.function && typeof item.function === "object"
				? (item.function as Record<string, unknown>)
				: item;
		if (typeof fn.name !== "string") continue;
		const parametersJson = capText(JSON.stringify(fn.parameters ?? fn.input_schema, null, 2) ?? "");
		out.push({
			name: fn.name,
			...(parametersJson ? { parametersJson } : {}),
			...(typeof fn.description === "string" ? { description: fn.description } : {}),
			schemaChars: JSON.stringify(item).length,
		});
	}
	return out;
}

export function extractTraceFromCapture(
	entryId: string,
	capture: RawTraceCapture,
	prevContextCount: number,
	meta?: { provider?: string; model?: string; usage?: UsageInfo },
): EntryTrace {
	const payloadObj =
		capture.payload && typeof capture.payload === "object" && !Array.isArray(capture.payload)
			? (capture.payload as Record<string, unknown>)
			: undefined;

	const systemPrompt = extractSystemPrompt(capture.contextMessages, payloadObj);
	const tools = extractTools(payloadObj);

	const isNonSystemMessage = (m: unknown) => {
		if (!m || typeof m !== "object") return false;
		const role = (m as { role?: unknown }).role;
		return role !== "system" && role !== "developer";
	};
	const rawMessages = Array.isArray(capture.contextMessages)
		? capture.contextMessages.filter(isNonSystemMessage)
		: Array.isArray(payloadObj?.messages)
			? payloadObj.messages.filter(isNonSystemMessage)
			: Array.isArray(payloadObj?.input)
				? payloadObj.input.filter(isNonSystemMessage)
				: [];

	const effectivePrevCount = prevContextCount <= rawMessages.length ? prevContextCount : 0;
	const contextMessages: TraceContextMessage[] = rawMessages.map((raw, index) => {
		const msg = raw as Record<string, unknown>;
		const role = typeof msg.role === "string" ? msg.role : typeof msg.type === "string" ? msg.type : "unknown";
		const { text, rawChars, toolNames } = extractMessageContent(msg);
		const fallback =
			toolNames.length > 0
				? `Tools: ${toolNames.join(", ")}`
				: typeof msg.toolName === "string"
					? msg.toolName
					: `(${role})`;
		return {
			index,
			role,
			preview: compactPreview(text, fallback),
			...(capText(text) ? { fullText: capText(text) } : {}),
			chars: rawChars,
			...(toolNames.length > 0 ? { toolNames } : {}),
			isNew: index >= effectivePrevCount,
		};
	});

	const systemChars = systemPrompt?.length ?? 0;
	const toolsChars = tools.reduce((sum, tool) => sum + tool.schemaChars, 0);
	let historyChars = 0;
	let newMessagesChars = 0;
	for (const msg of contextMessages) {
		if (msg.isNew) newMessagesChars += msg.chars;
		else historyChars += msg.chars;
	}
	const breakdown: TraceSizeBreakdown = {
		systemChars,
		toolsChars,
		historyChars,
		newMessagesChars,
		totalChars: systemChars + toolsChars + historyChars + newMessagesChars,
	};

	const { json, truncated } = sanitizePayload(capture.payload);
	const responseHeaders = sanitizeHeaders(capture.responseHeaders);

	return {
		entryId,
		timestamp: capture.timestamp ?? Date.now(),
		...(meta?.provider ? { provider: meta.provider } : {}),
		...(meta?.model ? { model: meta.model } : {}),
		...(capture.status !== undefined ? { status: capture.status } : {}),
		...(responseHeaders ? { responseHeaders } : {}),
		...(meta?.usage ? { usage: meta.usage } : {}),
		...(systemPrompt ? { systemPrompt: capText(systemPrompt) ?? systemPrompt } : {}),
		tools,
		contextMessages,
		breakdown,
		...(json ? { payloadJson: json } : {}),
		...(truncated ? { payloadTruncated: true } : {}),
	};
}

/**
 * Per-session sidecar trace store (`<tracesDir>/<sessionId>.jsonl`). Keeps an in-memory map,
 * loads lazily from disk on first access, and serializes append writes off the hot path.
 */
export class SessionTraceStore {
	private readonly entries = new Map<string, EntryTrace>();
	private loaded = false;
	private writeQueue: Promise<void> = Promise.resolve();

	constructor(private readonly filePath?: string) {}

	private ensureLoaded(): void {
		if (this.loaded) return;
		this.loaded = true;
		if (!this.filePath || !existsSync(this.filePath)) return;
		try {
			const content = readFileSync(this.filePath, "utf8");
			for (const line of content.split("\n")) {
				if (!line.trim()) continue;
				try {
					const parsed = JSON.parse(line) as EntryTrace;
					if (parsed && typeof parsed.entryId === "string") {
						this.entries.set(parsed.entryId, parsed);
					}
				} catch {
					// Ignore malformed trailing line if a previous write was interrupted.
				}
			}
		} catch (error) {
			log.warn("failed to load session trace file", error);
		}
	}

	has(entryId: string): boolean {
		this.ensureLoaded();
		return this.entries.has(entryId);
	}

	tracedIds(): Set<string> {
		this.ensureLoaded();
		return new Set(this.entries.keys());
	}

	get(entryId: string): EntryTrace | null {
		this.ensureLoaded();
		return this.entries.get(entryId) ?? null;
	}

	record(trace: EntryTrace): void {
		this.ensureLoaded();
		this.entries.set(trace.entryId, trace);
		if (!this.filePath) return;
		const path = this.filePath;
		const line = `${JSON.stringify(trace)}\n`;
		this.writeQueue = this.writeQueue
			.then(async () => {
				await mkdir(dirname(path), { recursive: true });
				await appendFile(path, line, "utf8");
			})
			.catch((error) => {
				log.warn("failed to persist session trace", error);
			});
	}

	async flush(): Promise<void> {
		await this.writeQueue;
	}
}
