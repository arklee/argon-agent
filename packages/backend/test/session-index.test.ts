import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SessionRegistry } from "../src/registry.ts";
import { MAX_FIRST_MESSAGE, readSessionFile, readSessionSummary, SessionIndex } from "../src/session-index.ts";
import { SessionPrefs } from "../src/session-prefs.ts";

let root: string;
let project: string;
let file: string;
const created = "2026-01-01T00:00:00.000Z";
const header = (id: string) => `${JSON.stringify({ type: "session", id, timestamp: created, cwd: "/project" })}\n`;
const line = (role: string, timestamp?: number, content: unknown = "hi") =>
	`${JSON.stringify({ type: "message", timestamp: created, message: { role, content, timestamp } })}\n`;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "argon-session-index-"));
	project = join(root, "project");
	mkdirSync(project);
	file = join(project, "session.jsonl");
	writeFileSync(file, header("one") + line("user", 100));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("SessionIndex", () => {
	it("only reads new and changed files, evicts deleted paths and does not retain the full transcript", async () => {
		const read = vi.fn(readSessionFile);
		const index = new SessionIndex(root, read);
		const other = join(project, "other.jsonl");
		const initial = await index.list();
		const [first] = initial;
		expect(first).not.toHaveProperty("allMessagesText");
		expect(await index.list()).toBe(initial);
		expect(read).toHaveBeenCalledTimes(1);

		writeFileSync(other, header("two") + line("user", 200));
		const added = await index.list();
		expect(added.map((info) => info.id)).toEqual(["two", "one"]);
		expect(added[1]).toBe(first);
		appendFileSync(file, `${line("assistant", 300)}{"type":"session_info","name":"  New name  "}\n`);
		const updated = await index.list();
		expect(updated[0]).toMatchObject({ name: "New name", messageCount: 2, lastPromptAt: 100, modified: new Date(300) });
		expect(updated[1]).toBe(added[0]);
		expect(read.mock.calls.map(([path]) => path)).toEqual([file, other, file]);

		rmSync(other);
		expect(await index.list()).toEqual([updated[0]]);
		expect(read).toHaveBeenCalledTimes(3);
		writeFileSync(other, header("three") + line("user", 400));
		expect((await index.list())[0]?.id).toBe("three");
		expect(read).toHaveBeenCalledTimes(4);
	});

	it("reads only the two prefix samples and appended bytes, preserving earlier snapshots", async () => {
		const prefix = `${header("one")}${line("assistant", 900, "x".repeat(200000))}{"type":"session_info","name":"old"}\n`;
		writeFileSync(file, prefix);
		const index = new SessionIndex(root);
		const initial = await index.list();
		const extra = `${line("user", 300, "你好")}${line("user", 200)}{"type":"session_info","name":""}\n`;
		appendFileSync(file, extra);

		const handle = await open(file);
		const prototype: FileHandle = Object.getPrototypeOf(handle);
		await handle.close();
		const read = vi.spyOn(prototype, "read");
		let updated: Awaited<ReturnType<SessionIndex["list"]>>;
		try {
			updated = await index.list();
			const reads = await Promise.all(read.mock.results.map(({ value }) => value));
			expect(reads.reduce((sum, { bytesRead }) => sum + bytesRead, 0)).toBe(512 + Buffer.byteLength(extra));
			expect(read).toHaveBeenLastCalledWith(expect.any(Buffer), 0, Buffer.byteLength(extra), Buffer.byteLength(prefix));
		} finally {
			read.mockRestore();
		}
		expect(updated).toEqual([await readSessionSummary(file, statSync(file).mtimeMs)]);
		expect(updated[0]).toMatchObject({
			messageCount: 3,
			firstMessage: "你好",
			lastPromptAt: 200,
			modified: new Date(900),
		});
		expect(updated[0]?.name).toBeUndefined();
		expect(initial[0]).toMatchObject({ name: "old", messageCount: 1, firstMessage: "(no messages)" });
		expect(initial[0]?.lastPromptAt).toBeUndefined();
		expect(await index.list()).toBe(updated);
	});

	it("restarts after larger and smaller in-place rewrites, checking both ends of the prefix", async () => {
		const padding = line("assistant", 500, "x".repeat(1000));
		const original = header("one") + padding + line("user", 100, "old");
		writeFileSync(file, original);
		const ino = statSync(file).ino;
		const index = new SessionIndex(root);
		await index.list();

		// A changed header alone, then a changed tail alone, with the old offset still in range.
		writeFileSync(file, header("two") + padding + line("user", 100, "old") + line("assistant", 600));
		expect((await index.list())[0]).toMatchObject({ id: "two", messageCount: 3 });
		writeFileSync(
			file,
			header("two") + padding + line("user", 200, "new") + line("assistant", 400) + line("user", 300),
		);
		expect((await index.list())[0]).toMatchObject({
			firstMessage: "new",
			messageCount: 4,
			modified: new Date(500),
			lastPromptAt: 300,
		});
		writeFileSync(file, header("two"));
		expect(statSync(file).ino).toBe(ino);
		expect((await index.list())[0]).toMatchObject({
			messageCount: 0,
			firstMessage: "(no messages)",
			modified: new Date(created),
		});
		appendFileSync(file, line("user", 400, "after rewrite"));
		expect((await index.list())[0]).toMatchObject({ messageCount: 1, firstMessage: "after rewrite" });
	});

	it("rejects a checkpoint on a new inode even when the file grew and both samples match", async () => {
		const padding = line("assistant", 500, "x".repeat(1000));
		const body = (text: string) => header("one") + padding + line("user", 100, text) + padding;
		writeFileSync(file, body("old"));
		const index = new SessionIndex(root);
		await index.list();
		const replacement = join(project, "pending");
		writeFileSync(replacement, body("new") + line("user", 200));
		expect(statSync(replacement).ino).not.toBe(statSync(file).ino);
		renameSync(replacement, file);
		expect((await index.list())[0]).toMatchObject({ messageCount: 4, firstMessage: "new", lastPromptAt: 200 });
	});

	it("restarts from zero when pi truncates the file between stat and read", async () => {
		const index = new SessionIndex(root, async (path, stats, previous) => {
			if (previous) writeFileSync(path, header("rewritten"));
			return readSessionFile(path, stats, previous);
		});
		await index.list();
		appendFileSync(file, line("user", 200));
		expect(await index.list({ forCleanup: true })).toMatchObject([{ id: "rewritten", messageCount: 0 }]);
	});

	it("detects an equal-size rewrite and a replacement with the same size and mtime", async () => {
		const index = new SessionIndex(root);
		await index.list();
		writeFileSync(file, header("one") + line("user", 200));
		utimesSync(file, 1000, 1000);
		expect((await index.list())[0]?.lastPromptAt).toBe(200);
		const replacement = join(project, "pending");
		writeFileSync(replacement, header("two") + line("user", 300));
		utimesSync(replacement, 1000, 1000);
		renameSync(replacement, file);
		expect((await index.list())[0]).toMatchObject({ id: "two", lastPromptAt: 300 });
	});

	it("shares a pending scan and supports targeted and full invalidation", async () => {
		const read = vi.fn(readSessionFile);
		const index = new SessionIndex(root, read);
		writeFileSync(join(project, "other.jsonl"), header("two"));
		const [first, second] = await Promise.all([index.list(), index.list()]);
		expect(second).toBe(first);
		expect(read).toHaveBeenCalledTimes(2);
		index.invalidate(file);
		await index.list();
		expect(read).toHaveBeenCalledTimes(3);
		expect(read.mock.calls[2]?.[0]).toBe(file);
		index.invalidate();
		await index.list();
		expect(read).toHaveBeenCalledTimes(5);
	});

	it("does not restore stale data when invalidation overtakes a pending read", async () => {
		let release!: () => void;
		let started!: () => void;
		const pending = new Promise<void>((resolve) => {
			release = resolve;
		});
		const entered = new Promise<void>((resolve) => {
			started = resolve;
		});
		const read = vi.fn(readSessionFile).mockImplementationOnce(async (...params) => {
			const info = await readSessionFile(...params);
			started();
			await pending;
			return info;
		});
		const index = new SessionIndex(root, read);
		const first = index.list();
		await entered;
		index.invalidate(file);
		appendFileSync(file, line("user", 999));
		expect((await index.list())[0]?.lastPromptAt).toBe(999);
		release();
		await first;
		expect((await index.list())[0]?.lastPromptAt).toBe(999);
		expect(read).toHaveBeenCalledTimes(2);
	});

	it("limits discovery to project directories like pi, including linked projects", async () => {
		const sessions = join(root, "sessions");
		mkdirSync(sessions);
		symlinkSync(project, join(sessions, "linked"), "junction");
		writeFileSync(join(sessions, "top.jsonl"), header("top"));
		mkdirSync(join(project, "nested"));
		writeFileSync(join(project, "nested", "child.jsonl"), header("nested"));
		writeFileSync(join(project, "other.json"), header("other"));
		writeFileSync(join(project, "unrelated.jsonl"), `{}\n${header("not-first")}`);
		expect((await new SessionIndex(sessions).list()).map((info) => info.id)).toEqual(["one"]);
	});

	it("skips unreadable files for display, retries them and blocks cleanup while incomplete", async () => {
		const other = join(project, "other.jsonl");
		writeFileSync(other, header("two"));
		let denied = true;
		const index = new SessionIndex(root, async (path, stats, previous) => {
			if (denied && path === other) throw new Error("denied");
			return readSessionFile(path, stats, previous);
		});
		expect((await index.list()).map((info) => info.id)).toEqual(["one"]);
		await expect(index.list({ forCleanup: true })).rejects.toThrow("incomplete");
		denied = false;
		expect(await index.list({ forCleanup: true })).toHaveLength(2);
	});
});

describe("session summaries", () => {
	it("matches pi's list fields while recording the last user prompt separately", async () => {
		writeFileSync(
			file,
			[
				header("one"),
				line("user", 300, [{ type: "image", data: "test" }]),
				line("user", 200, [
					{ type: "text", text: "hi" },
					{ type: "text", text: "你好" },
				]),
				line("assistant", 500),
				line("toolResult", 900),
				'{"type":"session_info","name":"  renamed  "}\n',
			].join(""),
		);
		writeFileSync(
			join(project, "empty.jsonl"),
			`${header("empty")}{"type":"session_info","name":"old"}\n{"type":"session_info","name":""}\n`,
		);
		const expected = await SessionManager.listAll(project);
		const actual = await new SessionIndex(root).list();
		expect(actual.map(({ lastPromptAt, ...info }) => info)).toEqual(
			expected.map(({ allMessagesText, parentSessionPath, ...info }) => info),
		);
		expect(actual.find((info) => info.id === "one")).toMatchObject({
			lastPromptAt: 200,
			firstMessage: "hi 你好",
			name: "renamed",
		});
		expect(actual.find((info) => info.id === "empty")?.lastPromptAt).toBeUndefined();
	});

	it("tolerates broken lines and indexes a partial tail after the write completes", async () => {
		const index = new SessionIndex(root);
		const tail = line("user", 800);
		writeFileSync(file, `bad json\n${header("one")}${line("user")}broken\n${tail.slice(0, -4)}`);
		expect((await index.list())[0]).toMatchObject({ lastPromptAt: Date.parse(created), messageCount: 1 });
		appendFileSync(file, tail.slice(-4));
		expect((await index.list())[0]).toMatchObject({ lastPromptAt: 800, messageCount: 2 });
	});

	it("recomputes the mtime fallback on append until a message contributes activity", async () => {
		writeFileSync(file, header("one").replace(created, "invalid"));
		utimesSync(file, 1000, 1000);
		const index = new SessionIndex(root);
		expect((await index.list())[0]?.modified).toEqual(new Date(1000000));
		appendFileSync(file, '{"type":"message","message":{"role":"user","timestamp":900}}\n');
		utimesSync(file, 2000, 2000);
		expect((await index.list())[0]).toMatchObject({ modified: new Date(2000000), lastPromptAt: 900 });
		appendFileSync(file, line("assistant", 300));
		expect((await index.list())[0]).toMatchObject({ modified: new Date(300), lastPromptAt: 900 });
	});

	it("shows a valid unterminated entry without committing it, including a subsequent newline repair", async () => {
		const index = new SessionIndex(root);
		const tail = line("user", 800).trimEnd();
		appendFileSync(file, tail);
		const provisional = await index.list();
		expect(provisional[0]).toMatchObject({ lastPromptAt: 800, messageCount: 2 });
		appendFileSync(file, "invalid\n");
		expect((await index.list())[0]).toMatchObject({ lastPromptAt: 100, messageCount: 1, modified: new Date(100) });
		expect(provisional[0]?.messageCount).toBe(2);
		appendFileSync(file, tail);
		const visible = await index.list();
		expect(visible[0]).toMatchObject({ lastPromptAt: 800, messageCount: 2 });
		appendFileSync(file, "\n");
		expect(await index.list()).toEqual(visible);
		appendFileSync(file, line("assistant", 900));
		expect((await index.list())[0]).toMatchObject({ lastPromptAt: 800, messageCount: 3, modified: new Date(900) });
	});

	it("re-reads an unfinished UTF-8 character split across appends and a chunk boundary", async () => {
		writeFileSync(file, header("one"));
		const index = new SessionIndex(root);
		await index.list();
		const message = Buffer.from(line("user", 800, "你好😀"));
		const padding = Buffer.alloc(64 * 1024 - message.indexOf("😀") - 2, 0x20);
		const bytes = Buffer.concat([padding, message]);
		appendFileSync(file, bytes.subarray(0, 64 * 1024));
		expect((await index.list())[0]).toMatchObject({ messageCount: 0, firstMessage: "(no messages)" });
		appendFileSync(file, bytes.subarray(64 * 1024));
		expect((await index.list())[0]).toMatchObject({ messageCount: 1, firstMessage: "你好😀" });
	});

	it("caps joined text without splitting surrogate pairs in the cache or in loaded sessions", async () => {
		const prefix = "x".repeat(MAX_FIRST_MESSAGE - 2);
		writeFileSync(
			file,
			header("one") +
				line("user", 100, [
					{ type: "text", text: prefix },
					{ type: "text", text: "😀more" },
				]),
		);
		const read = vi.fn(readSessionFile);
		const sessionIndex = new SessionIndex(root, read);
		expect((await sessionIndex.list())[0]?.firstMessage).toBe(`${prefix} `);
		expect(await read.mock.results[0]?.value).toMatchObject({
			checkpoint: { summary: { firstMessage: `${prefix} ` } },
		});

		const registry = Object.create(SessionRegistry.prototype) as SessionRegistry;
		const loaded = {
			sessionId: "one",
			snapshot: () => ({ state: { items: [{ kind: "user", text: `${prefix}😀more` }] } }),
		};
		Object.assign(registry, {
			sessionIndex,
			sessions: new Map([["one", loaded]]),
			prefs: new SessionPrefs(root),
			folderless: { has: () => false },
		});
		expect((await registry.list())[0]?.firstMessage).toBe(`${prefix}😀`);
	});

	it("handles multi-byte lines larger than a stream chunk and no trailing newline", async () => {
		const text = "你好".repeat(30000);
		writeFileSync(file, header("one") + line("user", 7, text) + line("assistant", 9, "x".repeat(90000)).trimEnd());
		expect((await new SessionIndex(root).list())[0]).toMatchObject({
			firstMessage: text.slice(0, MAX_FIRST_MESSAGE),
			lastPromptAt: 7,
			messageCount: 2,
		});
	});
});
