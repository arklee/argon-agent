import { createHash } from "node:crypto";
import type { EntryTrace, TraceContextMessage, TraceSizeBreakdown, TraceToolSummary, UsageInfo } from "@argon/shared";
import { buildSessionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { REQUEST_ENTRY, toUsage } from "./translate.ts";

const MAX_PAYLOAD_CHARS = 512_000;
const MAX_FULL_TEXT_CHARS = 16_000;
const MAX_PREVIEW_CHARS = 160;

const SENSITIVE_KEYS =
	/^(api_?key|authorization|access_?token|refresh_?token|id_?token|bearer_?token|token|secret|client_?secret|password|x[-_]api[-_]key|proxy[-_]authorization)$/i;

export interface RawTraceCapture {
	contextMessages?: unknown[];
	payload?: unknown;
	status?: number;
	thinkingLevel?: string;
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
	const tools = extractTools(
		payloadObj ? (sanitizeValue(payloadObj, new WeakSet()) as Record<string, unknown>) : undefined,
	);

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

	return {
		entryId,
		timestamp: capture.timestamp ?? Date.now(),
		...(meta?.provider ? { provider: meta.provider } : {}),
		...(meta?.model ? { model: meta.model } : {}),
		...(capture.status !== undefined ? { status: capture.status } : {}),
		...(meta?.usage ? { usage: meta.usage } : {}),
		...(systemPrompt ? { systemPrompt: systemPrompt.trim() } : {}),
		tools,
		contextMessages,
		breakdown,
	};
}

export interface RequestHeader {
	systemPrompt?: string;
	tools: TraceToolSummary[];
}
export interface RequestRecord {
	messageEntryId: string;
	headerHash: string;
	header?: RequestHeader;
	thinkingLevel?: string;
	status?: number;
}

export function readRequest(data: unknown): RequestRecord | undefined {
	if (!data || typeof data !== "object") return undefined;
	const d = data as Record<string, unknown>;
	if (
		typeof d.messageEntryId !== "string" ||
		!d.messageEntryId ||
		typeof d.headerHash !== "string" ||
		!/^[a-f0-9]{64}$/.test(d.headerHash)
	)
		return undefined;
	if (d.thinkingLevel !== undefined && typeof d.thinkingLevel !== "string") return undefined;
	if (d.status !== undefined && (typeof d.status !== "number" || !Number.isFinite(d.status))) return undefined;
	if (d.header !== undefined) {
		if (!d.header || typeof d.header !== "object" || Array.isArray(d.header)) return undefined;
		const h = d.header as Record<string, unknown>;
		if (
			!(h.systemPrompt === undefined || typeof h.systemPrompt === "string") ||
			!Array.isArray(h.tools) ||
			!h.tools.every((t: unknown) => {
				if (!t || typeof t !== "object") return false;
				const x = t as Record<string, unknown>;
				return (
					typeof x.name === "string" &&
					typeof x.schemaChars === "number" &&
					Number.isFinite(x.schemaChars) &&
					x.schemaChars >= 0 &&
					(x.description === undefined || typeof x.description === "string") &&
					(x.parametersJson === undefined || typeof x.parametersJson === "string")
				);
			})
		)
			return undefined;
	}
	return d as unknown as RequestRecord;
}

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.entries(value)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([k, v]) => [k, canonical(v)]),
		);
	return value;
}
export function headerHash(header: RequestHeader): string {
	return createHash("sha256")
		.update(JSON.stringify(canonical({ systemPrompt: header.systemPrompt, tools: header.tools })))
		.digest("hex");
}
export function makeRequestRecord(
	entries: SessionEntry[],
	messageEntryId: string,
	capture: RawTraceCapture,
	meta: { provider?: string; model?: string; thinkingLevel?: string },
	cache: Map<string, RequestHeader>,
): RequestRecord {
	const payload =
		capture.payload && typeof capture.payload === "object" && !Array.isArray(capture.payload)
			? (capture.payload as Record<string, unknown>)
			: undefined;
	const systemPrompt = extractSystemPrompt(capture.contextMessages, payload);
	const header: RequestHeader = {
		...(systemPrompt?.trim() ? { systemPrompt: systemPrompt.trim() } : {}),
		tools: extractTools(payload ? (sanitizeValue(payload, new WeakSet()) as Record<string, unknown>) : undefined),
	};
	const hash = headerHash(header);
	cache.set(hash, header);
	const byId = new Map(entries.map((e) => [e.id, e]));
	const previous = previousRequest(byId, byId.get(messageEntryId)?.parentId ?? null);
	return {
		messageEntryId,
		headerHash: hash,
		...(previous?.record.headerHash === hash ? {} : { header }),
		...(meta.thinkingLevel !== undefined ? { thinkingLevel: meta.thinkingLevel } : {}),
		...(capture.status !== undefined ? { status: capture.status } : {}),
	};
}

export function previousRequest(
	byId: ReadonlyMap<string, SessionEntry>,
	start: string | null,
): { entry: SessionEntry; record: RequestRecord } | undefined {
	let id = start;
	while (id) {
		const entry = byId.get(id);
		if (!entry) break;
		if (entry.type === "custom" && entry.customType === REQUEST_ENTRY) {
			const record = readRequest(entry.data);
			if (record) return { entry, record };
		}
		id = entry.parentId;
	}
	return undefined;
}
function resolveHeader(
	byId: Map<string, SessionEntry>,
	start: string | null,
	record: RequestRecord,
	cache: Map<string, RequestHeader>,
): RequestHeader | undefined {
	if (record.header) {
		cache.set(record.headerHash, record.header);
		return record.header;
	}
	let cursor = start;
	while (cursor) {
		const prev = previousRequest(byId, cursor);
		if (!prev) break;
		if (prev.record.headerHash === record.headerHash && prev.record.header) {
			cache.set(record.headerHash, prev.record.header);
			return prev.record.header;
		}
		cursor = prev.entry.parentId;
	}
	return cache.get(record.headerHash);
}
export function rebuildRequest(
	entries: SessionEntry[],
	entryId: string,
	cache: Map<string, RequestHeader>,
): EntryTrace | null {
	const byId = new Map(entries.map((e) => [e.id, e]));
	const assistant = byId.get(entryId);
	if (assistant?.type !== "message" || assistant.message.role !== "assistant") return null;
	const recordEntry = entries.find(
		(e) => e.type === "custom" && e.customType === REQUEST_ENTRY && readRequest(e.data)?.messageEntryId === entryId,
	);
	if (recordEntry?.type !== "custom") return null;
	const record = readRequest(recordEntry.data)!;
	const header = resolveHeader(byId, assistant.parentId, record, cache);
	const prev = previousRequest(byId, assistant.parentId);
	const prevHeader = prev && resolveHeader(byId, prev.entry.parentId, prev.record, cache);
	let compaction = false;
	let cursor = assistant.parentId;
	while (cursor && cursor !== prev?.entry.id) {
		const e = byId.get(cursor);
		if (!e) break;
		if (e.type === "compaction") compaction = true;
		cursor = e.parentId;
	}
	const context = assistant.parentId ? buildSessionContext(entries, assistant.parentId).messages : [];
	const previousAssistant = prev && byId.get(prev.record.messageEntryId);
	const prevCount =
		!compaction && previousAssistant?.parentId
			? buildSessionContext(entries, previousAssistant.parentId).messages.filter((m) => m.role !== "system").length
			: 0;
	const msg = assistant.message;
	const trace = extractTraceFromCapture(
		entryId,
		{ contextMessages: context, timestamp: Date.parse(assistant.timestamp), status: record.status },
		prevCount,
		{ provider: msg.provider, model: msg.model, usage: toUsage(msg.usage) },
	);
	const tools = header?.tools ?? [];
	const systemChars = header?.systemPrompt?.length ?? 0;
	const toolsChars = tools.reduce((n, t) => n + t.schemaChars, 0);
	const breakdown = {
		...trace.breakdown,
		systemChars,
		toolsChars,
		totalChars: systemChars + toolsChars + trace.breakdown.historyChars + trace.breakdown.newMessagesChars,
	};
	const systemChanged = header?.systemPrompt !== prevHeader?.systemPrompt;
	const oldNames = new Set(prevHeader?.tools.map((t) => t.name) ?? []);
	const newNames = new Set(tools.map((t) => t.name));
	const addedTools = [...newNames].filter((n) => !oldNames.has(n));
	const removedTools = [...oldNames].filter((n) => !newNames.has(n));
	const change: NonNullable<EntryTrace["header"]> = !prev
		? { kind: "initial" }
		: prev.record.headerHash === record.headerHash
			? { kind: "unchanged" }
			: {
					kind: "changed",
					systemChanged,
					...(systemChanged && prevHeader?.systemPrompt ? { previousSystemPrompt: prevHeader.systemPrompt } : {}),
					...(addedTools.length ? { addedTools } : {}),
					...(removedTools.length ? { removedTools } : {}),
				};
	return {
		...trace,
		...(header?.systemPrompt ? { systemPrompt: header.systemPrompt } : {}),
		...(record.thinkingLevel !== undefined ? { thinkingLevel: record.thinkingLevel } : {}),
		tools,
		breakdown,
		header: change,
	};
}
