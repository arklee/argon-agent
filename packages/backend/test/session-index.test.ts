import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionInfo } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLastPromptAt, SessionIndex } from "../src/session-index.ts";

let root: string;
let file: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "argon-session-index-"));
	mkdirSync(join(root, "project"));
	file = join(root, "project", "session.jsonl");
	writeFileSync(file, "{}\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("SessionIndex", () => {
	it("reuses the cached listing when files have not changed", async () => {
		const infos: SessionInfo[] = [];
		const listAll = vi.fn(async () => infos);
		const index = new SessionIndex(root, listAll);
		expect(await index.list()).toBe(infos);
		expect(await index.list()).toBe(infos);
		expect(listAll).toHaveBeenCalledTimes(1);
	});

	it.each(["append", "add"])("reloads after %s changes the fingerprint", async (change) => {
		const first: SessionInfo[] = [];
		const second: SessionInfo[] = [];
		const listAll = vi.fn<() => Promise<SessionInfo[]>>().mockResolvedValueOnce(first).mockResolvedValue(second);
		const index = new SessionIndex(root, listAll);
		expect(await index.list()).toBe(first);
		if (change === "append") appendFileSync(file, '{"message":"new"}\n');
		else writeFileSync(join(root, "project", "new.jsonl"), "{}\n");
		expect(await index.list()).toBe(second);
		expect(await index.list()).toBe(second);
		expect(listAll).toHaveBeenCalledTimes(2);
	});

	it("shares one pending load between concurrent callers", async () => {
		let release!: (infos: SessionInfo[]) => void;
		let started!: () => void;
		const entered = new Promise<void>((resolve) => {
			started = resolve;
		});
		const pending = new Promise<SessionInfo[]>((resolve) => {
			release = resolve;
		});
		const listAll = vi.fn(() => {
			started();
			return pending;
		});
		const index = new SessionIndex(root, listAll);
		const first = index.list();
		await entered;
		const second = index.list();
		expect(second).toBe(first);
		expect(listAll).toHaveBeenCalledTimes(1);
		const infos: SessionInfo[] = [];
		release(infos);
		expect(await Promise.all([first, second])).toEqual([infos, infos]);
	});

	it("invalidate forces a reload without file changes", async () => {
		const listAll = vi.fn(async (): Promise<SessionInfo[]> => []);
		const index = new SessionIndex(root, listAll);
		await index.list();
		index.invalidate();
		await index.list();
		expect(listAll).toHaveBeenCalledTimes(2);
	});
});

const line = (role: string, iso: string, messageTime?: number, filler = "") =>
	`${JSON.stringify({ type: "message", timestamp: iso, message: { role, content: filler, timestamp: messageTime } })}\n`;

describe("readLastPromptAt", () => {
	it("takes the last user message, not later assistant replies", async () => {
		writeFileSync(
			file,
			`{"type":"session"}\n${line("user", "2026-01-01T00:00:00Z", 100)}${line("user", "2026-01-01T00:00:01Z", 200)}${line("assistant", "2026-01-01T00:00:02Z", 300)}`,
		);
		expect(await readLastPromptAt(file)).toBe(200);
	});
	it("falls back to the entry timestamp and tolerates bad and partial lines", async () => {
		writeFileSync(file, `${line("user", "2026-01-01T00:00:00.000Z")}not json\n{"type":"message","message":{"role":"us`);
		expect(await readLastPromptAt(file)).toBe(Date.parse("2026-01-01T00:00:00.000Z"));
	});
	it("returns undefined without user messages", async () => {
		writeFileSync(file, `{"type":"session"}\n${line("assistant", "2026-01-01T00:00:00Z", 5)}`);
		expect(await readLastPromptAt(file)).toBeUndefined();
	});
	it("reads lines spanning several chunks, including multi-byte text", async () => {
		writeFileSync(
			file,
			`${line("user", "2026-01-01T00:00:00Z", 7, "你好".repeat(50))}${line("assistant", "2026-01-01T00:00:01Z", 9, "x".repeat(500))}`,
		);
		expect(await readLastPromptAt(file, 16)).toBe(7);
	});
});

describe("SessionIndex.lastPromptTimes", () => {
	it("rereads a file only when its size or mtime changed", async () => {
		writeFileSync(file, line("user", "2026-01-01T00:00:00Z", 1));
		utimesSync(file, 1000, 1000);
		const index = new SessionIndex(root, async () => []);
		expect((await index.lastPromptTimes([file])).get(file)).toBe(1);
		// Same size and mtime: the cached value stands even though the bytes differ.
		writeFileSync(file, line("user", "2026-01-01T00:00:00Z", 2));
		utimesSync(file, 1000, 1000);
		expect((await index.lastPromptTimes([file])).get(file)).toBe(1);
		appendFileSync(file, line("user", "2026-01-01T00:00:05Z", 5));
		expect((await index.lastPromptTimes([file])).get(file)).toBe(5);
	});
	it("gives undefined for missing files", async () => {
		const index = new SessionIndex(root, async () => []);
		expect((await index.lastPromptTimes([join(root, "gone.jsonl")])).get(join(root, "gone.jsonl"))).toBeUndefined();
	});
});
