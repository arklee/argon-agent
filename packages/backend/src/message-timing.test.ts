import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AgentSessionEvent,
	type AgentSessionRuntime,
	createAgentSessionRuntime,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ManagedSession } from "./managed-session.ts";
import { NESTED_READS_ENTRY } from "./nested-reads.ts";
import { ArgonSettingsStore } from "./settings.ts";
import {
	isPackageSource,
	MESSAGE_TIMING_ENTRY,
	messageToItem,
	projectHistory,
	TOOL_SOURCES_ENTRY,
} from "./translate.ts";

vi.mock(import("@earendil-works/pi-coding-agent"), async (importOriginal) => ({
	...(await importOriginal()),
	createAgentSessionRuntime: vi.fn(),
}));

afterEach(() => vi.restoreAllMocks());
const cwd = "/project";

async function loadSession(sessionManager = SessionManager.inMemory(cwd), sources: Record<string, string> = {}) {
	vi.spyOn(SessionManager, "create").mockReturnValue(sessionManager);
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const emit = (event: AgentSessionEvent) => {
		for (const listener of listeners) listener(event);
	};
	const tools = Object.keys(sources).map((name) => ({ name, execute: vi.fn() }));
	const approval = vi.fn<() => Promise<{ block: boolean } | undefined>>().mockResolvedValue(undefined);
	const runtime = {
		cwd,
		services: { settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }) },
		session: {
			agent: { state: { tools } },
			_beforeToolCall: async (
				_context: { context: { tools: typeof tools }; toolCall: { id: string; name: string }; args: unknown },
				_parentId?: string,
			) => approval(),
			sessionId: sessionManager.getSessionId(),
			sessionManager,
			getActiveToolNames: () => [],
			setActiveToolsByName: vi.fn(),
			subscribe(listener: (event: AgentSessionEvent) => void) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			bindExtensions: vi.fn(),
			resourceLoader: {
				getExtensions: () => ({ extensions: [], errors: [] }),
				getSkills: () => ({ diagnostics: [] }),
				getPrompts: () => ({ diagnostics: [] }),
				getThemes: () => ({ diagnostics: [] }),
			},
			extensionRunner: {
				getCommandDiagnostics: () => [],
				getShortcutDiagnostics: () => [],
				getEntryRenderer: () => undefined,
				getMessageRenderer: () => undefined,
				resolveToolRenderers: () => undefined,
			},
			getToolDefinition: () => undefined,
			getAllTools: () => Object.entries(sources).map(([name, source]) => ({ name, sourceInfo: { source } })),
			getAvailableThinkingLevels: () => ["off"],
			getContextUsage: () => undefined,
		},
		diagnostics: [],
		takeUnreportedDiagnostics: () => [],
	};
	vi.mocked(createAgentSessionRuntime).mockResolvedValueOnce(runtime as unknown as AgentSessionRuntime);
	const managed = await ManagedSession.load(
		{ kind: "new", cwd },
		{
			agentDir: "/agent",
			settings: new ArgonSettingsStore("/argon", undefined, { supported: true, mechanism: "seatbelt" }),
			modelRuntime: {} as ModelRuntime,
			resolveProjectTrust: async () => ({ trusted: false, info: { status: "undecided" } }),
		},
	);
	// Invoke the hook installed by ManagedSession after pi has selected the execution tool.
	const prepareTool = (id: string, name: string, parentId?: string, selected = tools) =>
		runtime.session._beforeToolCall({ context: { tools: selected }, toolCall: { id, name }, args: {} }, parentId);
	return { managed, emit, sessionManager, prepareTool, approval, tools };
}

const message = () => ({
	role: "assistant" as const,
	timestamp: 10,
	content: [{ type: "text" as const, text: "Done" }],
	api: "openai-responses" as const,
	provider: "openai",
	model: "test",
	stopReason: "stop" as const,
	usage: {
		input: 1,
		output: 2,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 3,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
});

describe("live custom message entry IDs", () => {
	it("tracks repeated notices flushed together before message_end", async () => {
		const { managed, sessionManager, emit } = await loadSession();
		const ids = [1, 2].map((timestamp) => {
			const custom = { role: "custom" as const, timestamp, customType: "test", content: "same", display: true };
			const id = sessionManager.appendCustomMessageEntry(custom.customType, custom.content, true);
			emit({ type: "message_start", message: custom });
			emit({ type: "message_end", message: custom });
			return id;
		});
		await Promise.resolve();
		expect(managed.snapshot().state.items.map((item) => item.entryId)).toEqual(ids);
	});

	it("maps a subagent result appended after message_end even with trailing metadata", async () => {
		const { managed, sessionManager, emit } = await loadSession();
		const custom = {
			role: "custom" as const,
			timestamp: 1,
			customType: "argon.subagent_notice",
			content: "done",
			display: true,
			details: { subagent: { event: "results", subagentIds: ["agent"] } },
		};
		emit({ type: "message_start", message: custom });
		emit({ type: "message_end", message: custom });
		const entryId = sessionManager.appendCustomMessageEntry(custom.customType, custom.content, true, custom.details);
		sessionManager.appendCustomEntry("other", {});
		await Promise.resolve();
		expect(managed.snapshot().state.items[0]).toMatchObject({ variant: "subagent", entryId });
	});
});

describe("assistant message timing", () => {
	it.each(["text_delta", "thinking_delta", "toolcall_start", "toolcall_delta"] as const)(
		"times from the first %s and persists after pi appends the message",
		async (type) => {
			const { managed, emit, sessionManager } = await loadSession();
			const assistant = message();
			const now = vi.spyOn(Date, "now").mockReturnValue(100);
			emit({ type: "message_start", message: assistant });
			emit({
				type: "message_update",
				message: assistant,
				assistantMessageEvent: { type: "text_start", contentIndex: 0, partial: assistant },
			});
			now.mockReturnValue(200);
			const delta = {
				type: "message_update",
				message: assistant,
				assistantMessageEvent: { type, contentIndex: 0, delta: "x", partial: assistant },
			} as AgentSessionEvent;
			emit(delta);
			now.mockReturnValue(300);
			emit(delta);
			now.mockReturnValue(500);
			emit({ type: "message_end", message: assistant });
			// Match pi 1.7's ordering: subscribers run before synchronous persistence.
			expect(sessionManager.getEntries().filter((entry) => entry.type === "message")).toHaveLength(0);
			const entryId = sessionManager.appendMessage(assistant);
			// Exercise the identity lookup when other metadata is now the leaf.
			sessionManager.appendCustomEntry("other", {});
			await Promise.resolve();
			const history = projectHistory(sessionManager.getBranch());
			const live = managed.snapshot().state.items[0];
			expect(live).toMatchObject({ timestamp: 10, completedAt: 500, generationMs: 300, streaming: false, entryId });
			const { entryId: _entryId, ...liveWithoutEntryId } = live!;
			expect(history.items).toEqual([{ ...liveWithoutEntryId, id: entryId }]);
			expect(sessionManager.getLeafEntry()).toMatchObject({
				type: "custom",
				customType: MESSAGE_TIMING_ENTRY,
				data: { messageEntryId: entryId, completedAt: 500, generationMs: 300 },
			});
			expect(sessionManager.buildSessionContext().messages).toEqual([assistant]);

			// A subsequent assistant with no deltas must not inherit the previous start time.
			const next = message();
			emit({ type: "message_start", message: next });
			emit({ type: "message_end", message: next });
			sessionManager.appendMessage(next);
			await Promise.resolve();
			expect(managed.snapshot().state.items[1]).not.toHaveProperty("generationMs");
			expect(projectHistory(sessionManager.getBranch()).items[1]).not.toHaveProperty("generationMs");
		},
	);

	it("ignores malformed and orphan timings, without adding transcript items", () => {
		const manager = SessionManager.inMemory(cwd);
		const id = manager.appendMessage(message());
		for (const data of [
			null,
			[],
			"bad",
			{},
			{ messageEntryId: id },
			{ messageEntryId: id, completedAt: NaN },
			{ messageEntryId: id, completedAt: Infinity },
			{ messageEntryId: id, completedAt: -1 },
			{ messageEntryId: id, completedAt: "500" },
			{ messageEntryId: id, completedAt: 500, generationMs: -1 },
			{ messageEntryId: id, completedAt: 500, generationMs: Infinity },
			{ messageEntryId: id, completedAt: 500, generationMs: null },
			{ messageEntryId: "missing", completedAt: 500 },
		]) {
			manager.appendCustomEntry(MESSAGE_TIMING_ENTRY, data);
		}
		expect(projectHistory(manager.getBranch()).items).toEqual([messageToItem(message(), id)]);
		manager.appendCustomEntry(MESSAGE_TIMING_ENTRY, { messageEntryId: id, completedAt: 500 });
		const item = projectHistory(manager.getBranch()).items[0];
		expect(item).toMatchObject({ id, timestamp: 10, completedAt: 500 });
		expect(item).not.toHaveProperty("generationMs");
	});

	it("restores the same timings from the persisted session file", () => {
		const dir = mkdtempSync(join(tmpdir(), "argon-message-timing-"));
		try {
			const manager = SessionManager.create(cwd, dir);
			const id = manager.appendMessage(message());
			manager.appendCustomEntry(MESSAGE_TIMING_ENTRY, { messageEntryId: id, completedAt: 500, generationMs: 300 });
			const reopened = SessionManager.open(manager.getSessionFile()!);
			expect(projectHistory(reopened.getBranch()).items).toEqual(projectHistory(manager.getBranch()).items);
			expect(projectHistory(reopened.getBranch()).items[0]).toMatchObject({ id, completedAt: 500, generationMs: 300 });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("retains timings through compaction, user-message branching and forks", () => {
		const manager = SessionManager.inMemory(cwd);
		const id = manager.appendMessage(message());
		const timingId = manager.appendCustomEntry(MESSAGE_TIMING_ENTRY, {
			messageEntryId: id,
			completedAt: 500,
			generationMs: 0,
		});
		const userId = manager.appendMessage({ role: "user", content: "next", timestamp: 600 });
		manager.appendCompaction("summary", userId, 100);
		expect(projectHistory(manager.getBranch()).items[0]).toMatchObject({ completedAt: 500, generationMs: 0 });
		// Fork/edit of a user message starts from its parent, retaining the previous timing.
		expect(manager.getEntry(userId)?.parentId).toBe(timingId);
		manager.branch(timingId);
		manager.createBranchedSession(timingId);
		expect(projectHistory(manager.getBranch()).items).toHaveLength(1);
		expect(projectHistory(manager.getBranch()).items[0]).toMatchObject({ id, completedAt: 500, generationMs: 0 });
		expect(manager.buildSessionContext().messages).toEqual([message()]);
	});
});

it.each(["codemode", "exec", "wait", "run_code"])(
	"restores %s reads from disk without changing model context",
	async (toolName) => {
		const dir = mkdtempSync(join(tmpdir(), "argon-nested-reads-"));
		try {
			const manager = SessionManager.create(cwd, dir);
			const { emit } = await loadSession(manager);
			const assistant = {
				...message(),
				content: [{ type: "toolCall" as const, id: "p", name: toolName, arguments: { code: "test" } }],
			};
			manager.appendMessage(assistant);
			const shown = "  const x = '汉字';\n";
			const hidden = "text not returned by the script";
			const prefix = "✅\n";
			const calls = [shown, hidden, "image note", "failed", "unrelated"].map((output, i) => {
				const id = `p/${i}`;
				const name = i === 4 ? "bash" : "read";
				const args = { path: "test.ts", offset: i + 1 };
				const tool = { toolCallId: id, toolName: name, parentToolCallId: "p" };
				emit({ type: "tool_execution_start", ...tool, args });
				const content = [
					{ type: "text", text: output },
					...(i === 2 ? [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }] : []),
				];
				emit({ type: "tool_execution_end", ...tool, isError: i === 3, result: { content } });
				return {
					id,
					name,
					arguments: args,
					...(i === 3 ? { status: "error" as const, error: "failed" } : { status: "ok" as const }),
				};
			});
			const result = {
				role: "toolResult" as const,
				toolName,
				toolCallId: "p",
				timestamp: 20,
				isError: false,
				content: [{ type: "text" as const, text: prefix + shown }],
				nestedCalls: { complete: true, calls },
			};
			emit({ type: "message_end", message: result });
			manager.appendMessage(result);
			await Promise.resolve();
			const reopened = SessionManager.open(manager.getSessionFile()!);
			expect(reopened.buildSessionContext().messages).toEqual([assistant, result]);
			const metadata = reopened.getBranch().find((e) => e.type === "custom" && e.customType === NESTED_READS_ENTRY);
			expect(metadata).toMatchObject({
				data: {
					reads: [
						{ id: "p/0", start: prefix.length, length: shown.length },
						{ id: "p/1", text: hidden },
					],
				},
			});
			expect(JSON.stringify(metadata)).not.toContain("const x");
			const { managed } = await loadSession(reopened);
			expect(managed.snapshot().state.tools).toMatchObject({
				"p/0": { output: shown, parentToolCallId: "p" },
				"p/1": { output: hidden },
				"p/2": { output: "" },
				"p/3": { output: "failed", status: "error" },
				"p/4": { output: "" },
			});
			expect(JSON.stringify(managed.getTree("summary"))).not.toContain(hidden);
			const nested = managed
				.getTree()
				.nodes.flatMap((n) => n.steps)
				.find((s) => s.toolCallId === "p")?.nestedCalls;
			expect(nested?.[0]?.output).toBe(shown);
			expect(nested?.[1]?.output).toBe(hidden);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

describe("tool execution provenance", () => {
	const call = (id: string, name: string) => ({ type: "toolCall" as const, id, name, arguments: {} });
	const result = (toolCallId: string, toolName: string) => ({
		role: "toolResult" as const,
		toolCallId,
		toolName,
		timestamp: 20,
		content: [],
		isError: false,
	});

	it.each([
		"npm:example@latest",
		"npm:@scope/package@1.2.3-beta.1",
		"git:github.com/example/repo@main",
		"git:git@host:org/repo.git",
		"git:https://code.example.com:443/acme/package.git@feature/example",
	])("preserves public package identity %s", (source) => expect(isPackageSource(source)).toBe(true));

	it.each([
		"git:https://user:fake-token@code.example.com/acme/package.git",
		"git:https://fake-token@code.example.com/acme/package.git",
		"git:code.example.com/acme/package?access_token=fake-token",
		"git:code.example.com/acme/package#fake-token",
		"npm:package@https://user:fake-token@code.example.com",
		"npm:fake-token@code.example.com/acme/package",
		"https://fake-token@code.example.com/acme/package.git",
	])("omits private installation strings from tool events, session files and replay (%s)", async (source) => {
		const dir = mkdtempSync(join(tmpdir(), "argon-tool-sources-"));
		try {
			const manager = SessionManager.create(cwd, dir);
			const { managed, emit, prepareTool } = await loadSession(manager, { lookup: source });
			const assistant = { ...message(), content: [call("a", "lookup")] };
			emit({ type: "message_start", message: assistant });
			emit({ type: "message_end", message: assistant });
			manager.appendMessage(assistant);
			await Promise.resolve();
			emit({ type: "tool_execution_start", toolCallId: "a", toolName: "lookup", args: {} });
			await prepareTool("a", "lookup");
			emit({ type: "tool_execution_start", toolCallId: "a/1", parentToolCallId: "a", toolName: "lookup", args: {} });
			await prepareTool("a/1", "lookup", "a");
			for (const toolCallId of ["a/1", "a"])
				emit({ type: "tool_execution_end", toolCallId, toolName: "lookup", isError: false, result: { content: [] } });
			const output = {
				...result("a", "lookup"),
				nestedCalls: { complete: true, calls: [{ id: "a/1", name: "lookup", status: "ok" as const }] },
			};
			emit({ type: "message_end", message: output });
			const messageEntryId = manager.appendMessage(output);
			await Promise.resolve();
			expect(managed.eventsSince(0)?.length).toBeGreaterThan(0);
			expect(JSON.stringify([managed.eventsSince(0), managed.snapshot(), managed.getAvailableTools()])).not.toContain(
				"fake-token",
			);
			expect(readFileSync(manager.getSessionFile()!, "utf8")).not.toContain("fake-token");
			const entries = manager.getBranch();
			expect(entries.some((entry) => entry.type === "custom" && entry.customType === TOOL_SOURCES_ENTRY)).toBe(false);
			// A file from another writer may contain the unsafe identity anyway.
			const history = projectHistory(
				[
					...entries,
					{
						type: "custom",
						id: "meta",
						timestamp: "2026-01-01",
						parentId: messageEntryId,
						customType: TOOL_SOURCES_ENTRY,
						data: {
							messageEntryId,
							toolCallId: "a",
							toolName: "lookup",
							calls: ["a", "a/1"].map((id) => ({ id, name: "lookup", source })),
						},
					},
				],
				() => source,
			);
			expect(JSON.stringify(history)).not.toContain("fake-token");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("publishes the approved source only with partial output and results, even after a registry refresh", async () => {
		const sources = { lookup: "npm:original" };
		const { managed, emit, prepareTool, tools } = await loadSession(undefined, sources);
		const tool = { toolCallId: "a", toolName: "lookup", args: {} };
		emit({ type: "tool_execution_start", ...tool });
		expect(managed.snapshot().state.tools.a?.recordedSource).toBeUndefined();
		await prepareTool(
			"a",
			"lookup",
			undefined,
			tools.map((t) => ({ ...t })),
		);
		sources.lookup = "npm:replacement";
		tools[0] = { name: "lookup", execute: vi.fn() };
		emit({ type: "tool_execution_update", ...tool, partialResult: { content: [{ type: "text", text: "first" }] } });
		expect(managed.snapshot().state.tools.a).toMatchObject({ output: "first", recordedSource: "npm:original" });
		emit({ type: "tool_execution_end", ...tool, result: { content: [] }, isError: false });
		expect(managed.eventsSince(0)?.map(({ event }) => event)).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: "tool_updated", recordedSource: "npm:original" }),
				expect.objectContaining({ type: "tool_ended", recordedSource: "npm:original" }),
			]),
		);
	});

	it.each(["old snapshot", "changed source", "nested queue", "skipped", "blocked", "reused id"])(
		"does not attest ambiguous or unapproved calls (%s)",
		async (reason) => {
			const sources = { lookup: "npm:original" };
			const { managed, emit, prepareTool, approval, tools } = await loadSession(undefined, sources);
			const parentToolCallId = reason === "nested queue" ? "p" : undefined;
			const toolCallId = parentToolCallId ? "p/1" : "a";
			const tool = { toolCallId, toolName: "lookup", args: {}, parentToolCallId };
			if (reason === "reused id") {
				emit({ type: "tool_execution_start", ...tool });
				await prepareTool(toolCallId, "lookup");
				emit({ type: "tool_execution_end", ...tool, result: { content: [] }, isError: false });
				expect(managed.snapshot().state.tools[toolCallId]?.recordedSource).toBe("npm:original");
			}
			const seq = managed.snapshot().seq;
			const selected = [...tools];
			if (reason === "old snapshot") tools[0] = { name: "lookup", execute: vi.fn() };
			emit({ type: "tool_execution_start", ...tool });
			if (reason === "nested queue" || reason === "changed source") sources.lookup = "npm:replacement";
			if (reason === "blocked") approval.mockResolvedValueOnce({ block: true });
			if (reason !== "skipped") await prepareTool(toolCallId, "lookup", parentToolCallId, selected);
			emit({
				type: "tool_execution_end",
				...tool,
				result: { content: [] },
				isError: reason === "blocked" || reason === "skipped",
			});
			expect(managed.snapshot().state.tools[toolCallId]?.recordedSource).toBeUndefined();
			expect(JSON.stringify(managed.eventsSince(seq))).not.toContain("recordedSource");
		},
	);

	it("reopens original package identities for direct and nested calls after a registry change", async () => {
		const dir = mkdtempSync(join(tmpdir(), "argon-tool-sources-"));
		try {
			const manager = SessionManager.create(cwd, dir);
			const sources = { lookup: "npm:@first/package", exec: "builtin" };
			const { managed, emit, prepareTool } = await loadSession(manager, sources);
			const assistant = { ...message(), content: [call("a", "lookup"), call("b", "exec"), call("c", "exec")] };
			emit({ type: "message_start", message: assistant });
			emit({ type: "message_end", message: assistant });
			manager.appendMessage(assistant);
			await Promise.resolve();
			const execute = async (
				toolCallId: string,
				toolName: string,
				parentToolCallId?: string,
				nested?: () => Promise<void>,
			) => {
				emit({ type: "tool_execution_start", toolCallId, toolName, args: {}, parentToolCallId });
				await prepareTool(toolCallId, toolName, parentToolCallId);
				await nested?.();
				emit({
					type: "tool_execution_end",
					toolCallId,
					toolName,
					result: { content: [] },
					isError: false,
					parentToolCallId,
				});
			};
			await execute("a", "lookup");
			await execute("b", "exec", undefined, async () => {
				await execute("b/1", "exec", "b", async () => {
					sources.lookup = "git:example.org/second";
					await execute("b/1/1", "lookup", "b/1");
				});
			});
			await execute("c", "exec");
			sources.lookup = "npm:replacement";
			expect(managed.snapshot().state.tools).toMatchObject({
				a: { recordedSource: "npm:@first/package" },
				"b/1/1": { source: "git:example.org/second", recordedSource: "git:example.org/second" },
			});
			const results = [
				result("a", "lookup"),
				{
					...result("b", "exec"),
					nestedCalls: {
						complete: true,
						calls: [
							{ id: "b/1", name: "exec", status: "ok" as const },
							{ id: "b/1/1", name: "lookup", status: "ok" as const },
						],
					},
				},
				result("c", "exec"),
			];
			for (const item of results) {
				emit({ type: "message_end", message: item });
				manager.appendMessage(item);
				manager.appendCustomEntry("other", {});
				await Promise.resolve();
			}
			const reopened = SessionManager.open(manager.getSessionFile()!);
			expect(reopened.buildSessionContext().messages).toEqual([assistant, ...results]);
			expect(
				reopened.getBranch().filter((e) => e.type === "custom" && e.customType === TOOL_SOURCES_ENTRY),
			).toHaveLength(2);
			const restored = (await loadSession(reopened, sources)).managed.snapshot().state;
			expect(restored.items).toMatchObject([
				{
					kind: "assistant",
					blocks: [{ toolCallId: "a", source: "npm:@first/package" }, { toolCallId: "b" }, { toolCallId: "c" }],
				},
			]);
			expect(restored.tools).toMatchObject({
				a: { recordedSource: "npm:@first/package", status: "done" },
				"b/1/1": { source: "git:example.org/second", recordedSource: "git:example.org/second", status: "done" },
			});
			for (const id of ["b", "b/1", "c"]) expect(restored.tools[id]?.recordedSource).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps registry hints separate from missing, mismatched or ambiguous execution metadata", () => {
		const manager = SessionManager.inMemory(cwd);
		manager.appendMessage({ ...message(), content: [call("a", "lookup")] });
		const messageEntryId = manager.appendMessage({
			...result("a", "lookup"),
			nestedCalls: { complete: true, calls: [{ id: "a/1", name: "lookup", status: "ok" }] },
		});
		const assertFallback = () => {
			const history = projectHistory(manager.getBranch(), () => "npm:today");
			expect(history.items).toMatchObject([{ blocks: [{ source: "npm:today" }] }]);
			expect(history.nestedToolEvents[0]).toMatchObject({ source: "npm:today" });
			for (const event of [...history.nestedToolEvents, ...history.toolResults])
				expect(event).not.toHaveProperty("recordedSource");
		};
		assertFallback();
		const record = { id: "a", name: "lookup", source: "npm:original" };
		const data = { messageEntryId, toolCallId: "a", toolName: "lookup", calls: [record] };
		for (const invalid of [
			null,
			{},
			{ ...data, messageEntryId: "missing" },
			{ ...data, toolCallId: "other" },
			{ ...data, toolName: "other" },
			{
				...data,
				calls: [
					null,
					{},
					{ ...record, source: "builtin" },
					{ ...record, name: "other" },
					{ ...record, id: "a/1", name: "other" },
					{ ...record, id: "a/2" },
				],
			},
		])
			manager.appendCustomEntry(TOOL_SOURCES_ENTRY, invalid);
		assertFallback();
		manager.appendCustomEntry(TOOL_SOURCES_ENTRY, data);
		expect(projectHistory(manager.getBranch()).toolResults[0]?.recordedSource).toBe("npm:original");
		manager.appendCustomEntry(TOOL_SOURCES_ENTRY, { ...data, calls: [{ ...record, source: "npm:conflict" }] });
		assertFallback();
	});
});
