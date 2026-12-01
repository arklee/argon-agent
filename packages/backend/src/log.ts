/**
 * Structured logger for Argon backend (and shared with desktop main process).
 * - Writes human-readable lines to stderr (stdout stays free for future stdio transport).
 * - Optionally appends JSONL to a rotating log file under `$ARGON_HOME/logs/`.
 * - Redacts sensitive fields and truncates oversized strings automatically.
 */

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;

export interface Logger {
	debug(message: string, extra?: unknown): void;
	info(message: string, extra?: unknown): void;
	warn(message: string, extra?: unknown): void;
	error(message: string, extra?: unknown): void;
	child(bindings: LogFields): Logger;
}

export interface FileLogOptions {
	dir: string;
	filename: string;
	/** Max bytes per file before rotation. Default: 5 MiB. */
	maxBytes?: number;
	/** Number of rotated archive files to keep. Default: 3. */
	maxFiles?: number;
}

const LEVEL_ORDER: Record<LogLevel, number> = {
	debug: 10,
	info: 20,
	warn: 30,
	error: 40,
};

const SENSITIVE_KEY = /(?:^|[_-])(token|authorization|apikey|api_key|password|passwd|secret|cookie|credential)s?$/i;
const MAX_STRING_LEN = 2048;
const MAX_DEPTH = 6;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_FILES = 3;

function parseLevel(raw: string | undefined): LogLevel {
	const normalized = raw?.trim().toLowerCase();
	if (normalized === "debug" || normalized === "info" || normalized === "warn" || normalized === "error") {
		return normalized;
	}
	return "info";
}

function parseDebugScopes(raw: string | undefined): Set<string> | "*" | undefined {
	if (!raw?.trim()) return undefined;
	const parts = raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	if (parts.length === 0) return undefined;
	if (parts.includes("*")) return "*";
	return new Set(parts);
}

let currentLevel: LogLevel = parseLevel(process.env.ARGON_LOG_LEVEL);
let debugScopes: Set<string> | "*" | undefined = parseDebugScopes(process.env.ARGON_LOG_DEBUG);
let stderrEnabled = true;

interface FileSink {
	path: string;
	maxBytes: number;
	maxFiles: number;
	size: number;
}

let fileSink: FileSink | undefined;

export function getLogLevel(): LogLevel {
	return currentLevel;
}

export function setLogLevel(level: LogLevel): void {
	currentLevel = level;
}

export function setDebugScopes(raw: string | undefined): void {
	debugScopes = parseDebugScopes(raw);
}

export function setStderrLogging(enabled: boolean): void {
	stderrEnabled = enabled;
}

export function getLogFilePath(): string | undefined {
	return fileSink?.path;
}

export function configureFileLogging(options: FileLogOptions): string {
	const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
	const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
	mkdirSync(options.dir, { recursive: true, mode: 0o700 });
	const filePath = join(options.dir, options.filename);
	let size = 0;
	try {
		size = statSync(filePath).size;
	} catch {
		size = 0;
	}
	fileSink = { path: filePath, maxBytes, maxFiles, size };
	return filePath;
}

export function disableFileLogging(): void {
	fileSink = undefined;
}

function shouldLog(level: LogLevel, scope?: string): boolean {
	if (LEVEL_ORDER[level] >= LEVEL_ORDER[currentLevel]) return true;
	if (level === "debug" && debugScopes) {
		if (debugScopes === "*") return true;
		if (scope && debugScopes.has(scope)) return true;
	}
	return false;
}

function truncate(value: string): string {
	if (value.length <= MAX_STRING_LEN) return value;
	return `${value.slice(0, MAX_STRING_LEN)}...[truncated, len=${value.length}]`;
}

function serializeError(err: Error, seen: WeakSet<object>, depth: number): Record<string, unknown> {
	const out: Record<string, unknown> = {
		name: err.name,
		message: truncate(err.message),
	};
	if (err.stack) out.stack = truncate(err.stack);
	const code = (err as { code?: unknown }).code;
	if (typeof code === "string" || typeof code === "number") out.code = code;
	const cause = (err as { cause?: unknown }).cause;
	if (cause !== undefined && depth < MAX_DEPTH) {
		out.cause = sanitize(cause, seen, depth + 1);
	}
	return out;
}

function sanitize(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
	if (value === null || value === undefined) return value;
	if (typeof value === "string") return truncate(value);
	if (typeof value === "number" || typeof value === "boolean") return value;
	if (typeof value === "bigint") return value.toString();
	if (typeof value === "symbol" || typeof value === "function") return `[${typeof value}]`;
	if (value instanceof Error) return serializeError(value, seen, depth);
	if (value instanceof Date) return value.toISOString();
	if (depth >= MAX_DEPTH) return "[max-depth]";
	if (typeof value === "object") {
		if (seen.has(value)) return "[circular]";
		seen.add(value);
		if (Array.isArray(value)) {
			return value.slice(0, 50).map((item) => sanitize(item, seen, depth + 1));
		}
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			if (v === undefined) continue;
			out[k] = SENSITIVE_KEY.test(k) ? "[REDACTED]" : sanitize(v, seen, depth + 1);
		}
		return out;
	}
	return String(value);
}

function formatStderrFields(fields: Record<string, unknown>): string {
	const parts: string[] = [];
	let errorBlock = "";
	for (const [k, v] of Object.entries(fields)) {
		if (v === undefined) continue;
		if (k === "err" && v && typeof v === "object" && "message" in v) {
			const e = v as { stack?: unknown; message?: unknown };
			errorBlock = `\n${typeof e.stack === "string" ? e.stack : String(e.message)}`;
			continue;
		}
		if (typeof v === "string") {
			parts.push(`${k}=${/\s/.test(v) ? JSON.stringify(v) : v}`);
		} else if (typeof v === "number" || typeof v === "boolean" || v === null) {
			parts.push(`${k}=${String(v)}`);
		} else {
			try {
				parts.push(`${k}=${JSON.stringify(v)}`);
			} catch {
				parts.push(`${k}=[unserializable]`);
			}
		}
	}
	const inline = parts.length > 0 ? ` ${parts.join(" ")}` : "";
	return `${inline}${errorBlock}`;
}

function rotateIfNeeded(sink: FileSink, incomingBytes: number): void {
	if (sink.size + incomingBytes <= sink.maxBytes) return;
	if (sink.maxFiles <= 0) {
		try {
			unlinkSync(sink.path);
		} catch {}
		sink.size = 0;
		return;
	}
	for (let i = sink.maxFiles; i >= 1; i--) {
		const target = `${sink.path}.${i}`;
		const source = i === 1 ? sink.path : `${sink.path}.${i - 1}`;
		try {
			if (i === sink.maxFiles && existsSync(target)) unlinkSync(target);
			if (existsSync(source)) renameSync(source, target);
		} catch {
			// Best-effort rotation; never break the app.
		}
	}
	sink.size = 0;
}

function writeFileLine(line: string): void {
	if (!fileSink) return;
	try {
		const bytes = Buffer.byteLength(line, "utf8");
		rotateIfNeeded(fileSink, bytes);
		appendFileSync(fileSink.path, line, { encoding: "utf8", mode: 0o600 });
		fileSink.size += bytes;
	} catch {
		// Never let logging failures crash the process.
	}
}

function normalizeExtra(extra: unknown): Record<string, unknown> {
	if (extra === undefined) return {};
	if (extra instanceof Error) return { err: sanitize(extra) };
	if (typeof extra === "object" && extra !== null && !Array.isArray(extra)) {
		return sanitize(extra) as Record<string, unknown>;
	}
	return { detail: sanitize(extra) };
}

function emit(level: LogLevel, scope: string | undefined, bindings: LogFields, message: string, extra?: unknown): void {
	if (!shouldLog(level, scope)) return;
	const now = new Date();
	const fields: Record<string, unknown> = {
		...(Object.keys(bindings).length > 0 ? (sanitize(bindings) as Record<string, unknown>) : {}),
		...normalizeExtra(extra),
	};

	if (stderrEnabled) {
		const time = now.toISOString().slice(11, 23);
		const scopeTag = scope ? ` [${scope}]` : "";
		const suffix = formatStderrFields(fields);
		try {
			process.stderr.write(`${time} ${level.padEnd(5)}${scopeTag} ${message}${suffix}\n`);
		} catch {
			// Ignore broken pipe on stderr.
		}
	}

	if (fileSink) {
		const record: Record<string, unknown> = {
			ts: now.toISOString(),
			level,
			...(scope ? { scope } : {}),
			msg: message,
			...fields,
		};
		try {
			writeFileLine(`${JSON.stringify(record)}\n`);
		} catch {
			// Ignore serialization errors.
		}
	}
}

export function createLogger(scope?: string, bindings: LogFields = {}): Logger {
	return {
		debug: (message, extra) => emit("debug", scope, bindings, message, extra),
		info: (message, extra) => emit("info", scope, bindings, message, extra),
		warn: (message, extra) => emit("warn", scope, bindings, message, extra),
		error: (message, extra) => emit("error", scope, bindings, message, extra),
		child: (more) => createLogger(scope, { ...bindings, ...more }),
	};
}

export const log: Logger = createLogger();
