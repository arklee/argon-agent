import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { makeRequestRecord, type RequestHeader, readRequest, rebuildRequest } from "../src/request-records.ts";
import { projectSessionTree } from "../src/session-tree.ts";
import { MESSAGE_TIMING_ENTRY, projectHistory, REQUEST_ENTRY } from "../src/translate.ts";

const assistant = (model = "test") => ({
	role: "assistant" as const,
	content: [{ type: "text" as const, text: "answer" }],
	api: "openai-completions" as const,
	provider: "openai",
	model,
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop" as const,
	timestamp: Date.now(),
});
const user = (text: string) => ({ role: "user" as const, content: text, timestamp: Date.now() });
type Tool = { name: string; parameters: object };
function add(m: SessionManager, prompt: string, options: { model?: string; thinking?: string; tools?: Tool[] } = {}) {
	const id = m.appendMessage(assistant(options.model));
	const record = makeRequestRecord(
		m.getEntries(),
		id,
		{ payload: { system: prompt, tools: options.tools ?? [] }, status: 200 },
		{ provider: "openai", model: options.model ?? "test", thinkingLevel: options.thinking },
		new Map<string, RequestHeader>(),
	);
	m.appendCustomEntry(REQUEST_ENTRY, record);
	return { id, record };
}
const trace = (m: SessionManager, id: string) => rebuildRequest(m.getEntries(), id, new Map())!;
const steps = (m: SessionManager) => projectSessionTree(m.getTree(), m.getLeafId(), "s").nodes.flatMap((n) => n.steps);
const tool = (name: string, type = "object"): Tool => ({ name, parameters: { type } });

describe("request records", () => {
	it("inlines the first header and a changed system prompt only", () => {
		const m = SessionManager.inMemory(process.cwd());
		const a = add(m, "one");
		const b = add(m, "one");
		const c = add(m, "two");
		expect(a.record.header).toBeDefined();
		expect(b.record.header).toBeUndefined();
		expect(c.record.header).toBeDefined();
		expect(trace(m, a.id).header).toEqual({ kind: "initial" });
		expect(trace(m, c.id).header).toMatchObject({ kind: "changed", systemChanged: true, previousSystemPrompt: "one" });
	});
	it("keeps model and thinking changes outside the header", () => {
		const m = SessionManager.inMemory(process.cwd());
		add(m, "same", { model: "a", thinking: "low" });
		const b = add(m, "same", { model: "b", thinking: "high" });
		expect(b.record.header).toBeUndefined();
		expect(b.record.thinkingLevel).toBe("high");
		expect(trace(m, b.id)).toMatchObject({ model: "b", thinkingLevel: "high", header: { kind: "unchanged" } });
		expect(steps(m).find((s) => s.entryId === b.id)).not.toHaveProperty("headerChange");
	});
	it("stores and compares the full long system prompt", () => {
		const m = SessionManager.inMemory(process.cwd());
		const first = `${"x".repeat(16001)} first`;
		const second = `${"x".repeat(16001)} second`;
		add(m, first);
		const b = add(m, second);
		expect(b.record.header?.systemPrompt).toBe(second);
		expect(trace(m, b.id)).toMatchObject({
			systemPrompt: second,
			header: { kind: "changed", previousSystemPrompt: first },
		});
	});
	it("rebuilds an omitted header after reopening with an empty cache", () => {
		const dir = mkdtempSync(join(tmpdir(), "argon-request-"));
		try {
			const m = SessionManager.create(dir, dir);
			add(m, "one");
			const b = add(m, "one");
			const reopened = SessionManager.open(m.getSessionFile()!, dir);
			expect(trace(reopened, b.id)).toMatchObject({ systemPrompt: "one", status: 200, header: { kind: "unchanged" } });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("resolves headers independently on two branches", () => {
		const m = SessionManager.inMemory(process.cwd());
		add(m, "base");
		const fork = m.getLeafId()!;
		add(m, "left");
		const left = add(m, "left");
		m.branch(fork);
		add(m, "right");
		const right = add(m, "right");
		expect(trace(m, left.id).systemPrompt).toBe("left");
		expect(trace(m, right.id).systemPrompt).toBe("right");
	});
	it("keeps records resolvable in a branched session file", () => {
		const dir = mkdtempSync(join(tmpdir(), "argon-request-"));
		try {
			const m = SessionManager.create(dir, dir);
			add(m, "fork");
			const b = add(m, "fork");
			const path = m.createBranchedSession(m.getLeafId()!);
			expect(trace(SessionManager.open(path!, dir), b.id).systemPrompt).toBe("fork");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it("resets new messages after compaction", () => {
		const m = SessionManager.inMemory(process.cwd());
		m.appendMessage(user("first"));
		add(m, "one");
		const kept = m.appendMessage(user("keep"));
		m.appendCompaction("summary", kept, 100);
		const b = add(m, "two");
		expect(trace(m, b.id).contextMessages.length).toBeGreaterThan(0);
		expect(trace(m, b.id).contextMessages.every((x) => x.isNew)).toBe(true);
	});
	it("reports added and removed tools", () => {
		const m = SessionManager.inMemory(process.cwd());
		add(m, "same", { tools: [tool("old"), tool("keep")] });
		const b = add(m, "same", { tools: [tool("new"), tool("keep")] });
		expect(trace(m, b.id).header).toEqual({
			kind: "changed",
			systemChanged: false,
			addedTools: ["new"],
			removedTools: ["old"],
		});
	});
	it("detects schema changes without reporting added or removed tools", () => {
		const m = SessionManager.inMemory(process.cwd());
		add(m, "same", { tools: [tool("same")] });
		const b = add(m, "same", { tools: [tool("same", "string")] });
		expect(trace(m, b.id).header).toEqual({ kind: "changed", systemChanged: false });
	});
	it("projects trace, header changes and generation time in the session tree", () => {
		const m = SessionManager.inMemory(process.cwd());
		const a = add(m, "one");
		const b = add(m, "two");
		m.appendCustomEntry(MESSAGE_TIMING_ENTRY, { messageEntryId: b.id, completedAt: 500, generationMs: 123 });
		expect(steps(m).find((s) => s.entryId === a.id)).toMatchObject({ hasTrace: true, headerChange: "initial" });
		expect(steps(m).find((s) => s.entryId === b.id)).toMatchObject({
			hasTrace: true,
			headerChange: "changed",
			generationMs: 123,
		});
	});
	it("does not project request records into the transcript", () => {
		const m = SessionManager.inMemory(process.cwd());
		const a = add(m, "one");
		const items = projectHistory(m.getBranch()).items;
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({ id: a.id, kind: "assistant" });
	});
	it("accepts legacy headers with extra metadata", () => {
		const legacy = {
			messageEntryId: "id",
			headerHash: "a".repeat(64),
			header: { systemPrompt: "old", tools: [], provider: "p", model: "m", thinkingLevel: "low" },
		};
		expect(readRequest(legacy)).toEqual(legacy);
	});
});
