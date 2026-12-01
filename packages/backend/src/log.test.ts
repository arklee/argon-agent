import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	configureFileLogging,
	createLogger,
	disableFileLogging,
	getLogLevel,
	setDebugScopes,
	setLogLevel,
	setStderrLogging,
} from "./log.ts";

describe("log", () => {
	let dir: string;
	const originalLevel = getLogLevel();

	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "argon-log-test-"));
		setStderrLogging(false);
		setLogLevel("info");
		setDebugScopes(undefined);
	});

	afterEach(() => {
		disableFileLogging();
		setStderrLogging(true);
		setLogLevel(originalLevel);
		setDebugScopes(undefined);
		rmSync(dir, { recursive: true, force: true });
	});

	it("writes JSONL with scope, child bindings, and respects info vs debug level", () => {
		const path = configureFileLogging({ dir, filename: "backend.log" });
		const log = createLogger("server").child({ connId: 7 });

		log.debug("hidden debug", { step: 1 });
		log.info("connected", { ok: true });

		setLogLevel("debug");
		log.debug("visible debug", { step: 2 });

		const lines = readFileSync(path, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>);
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatchObject({ level: "info", scope: "server", connId: 7, msg: "connected", ok: true });
		expect(lines[1]).toMatchObject({ level: "debug", scope: "server", connId: 7, msg: "visible debug", step: 2 });
	});

	it("supports scoped debug filtering while global level stays info", () => {
		const path = configureFileLogging({ dir, filename: "backend.log" });
		setDebugScopes("session");

		createLogger("server").debug("server debug");
		createLogger("session").debug("session debug", { sessionId: "s1" });

		const lines = readFileSync(path, "utf8")
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l) as Record<string, unknown>);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatchObject({ level: "debug", scope: "session", sessionId: "s1", msg: "session debug" });
	});

	it("redacts sensitive keys, truncates long strings, and handles errors and circular refs", () => {
		const path = configureFileLogging({ dir, filename: "backend.log" });
		const log = createLogger("auth");

		const circular: Record<string, unknown> = { a: 1 };
		circular.self = circular;

		const err = new Error("boom");
		log.error("failed", {
			token: "secret-token",
			apiKey: "sk-123",
			nested: { authorization: "Bearer xyz", safe: "ok" },
			long: "x".repeat(3000),
			circular,
			err,
		});

		const record = JSON.parse(readFileSync(path, "utf8").trim()) as Record<string, unknown>;
		expect(record.token).toBe("[REDACTED]");
		expect(record.apiKey).toBe("[REDACTED]");
		expect(record.nested).toEqual({ authorization: "[REDACTED]", safe: "ok" });
		expect(String(record.long)).toContain("[truncated, len=3000]");
		expect(record.circular).toEqual({ a: 1, self: "[circular]" });
		expect(record.err).toMatchObject({ name: "Error", message: "boom" });
	});

	it("rotates log files when maxBytes is exceeded and keeps at most maxFiles archives", () => {
		const path = configureFileLogging({ dir, filename: "backend.log", maxBytes: 250, maxFiles: 2 });
		const log = createLogger("rot");

		for (let i = 0; i < 12; i++) {
			log.info("entry", { i, payload: "a".repeat(60) });
		}

		expect(existsSync(path)).toBe(true);
		expect(existsSync(`${path}.1`)).toBe(true);
		expect(existsSync(`${path}.2`)).toBe(true);
		expect(existsSync(`${path}.3`)).toBe(false);
	});
});
