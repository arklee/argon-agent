import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSessionSummary, SessionIndex } from "../src/session-index.ts";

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
		const read = vi.fn(readSessionSummary);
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
		const read = vi.fn(readSessionSummary);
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
		const read = vi.fn(readSessionSummary).mockImplementationOnce(async (path, time) => {
			const info = await readSessionSummary(path, time);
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
		const index = new SessionIndex(root, async (path, time) => {
			if (denied && path === other) throw new Error("denied");
			return readSessionSummary(path, time);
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

	it("handles multi-byte lines larger than a stream chunk and no trailing newline", async () => {
		const text = "你好".repeat(30000);
		writeFileSync(file, header("one") + line("user", 7, text) + line("assistant", 9, "x".repeat(90000)).trimEnd());
		expect((await new SessionIndex(root).list())[0]).toMatchObject({
			firstMessage: text,
			lastPromptAt: 7,
			messageCount: 2,
		});
	});
});
