import type { ProjectTrustStatus, SessionEvent, SessionEventEnvelope } from "@argon/shared";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
	type AgentSession,
	type AgentSessionEvent,
	type AgentSessionRuntime,
	type AgentSessionRuntimeDiagnostic,
	createAgentSessionRuntime,
	createAgentSessionServices,
	type ModelRuntime,
	type ResourceDiagnostic,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExecSessionManager } from "../src/exec-session-manager.ts";
import { InteractionBroker } from "../src/interactions.ts";
import { type ExtensionSessionHost, ManagedSession, type SubagentRuntimeOptions } from "../src/managed-session.ts";
import { ModeRegistry } from "../src/preset-extension.ts";
import { ArgonSettingsStore } from "../src/settings.ts";
import { AgentConfigStore, resolveAgentConfig } from "../src/tool-presets.ts";

vi.mock(import("@earendil-works/pi-coding-agent"), async (importOriginal) => ({
	...(await importOriginal()),
	createAgentSessionRuntime: vi.fn(),
	createAgentSessionServices: vi.fn(),
}));

afterEach(() => vi.restoreAllMocks());

const cwd = "/project";

async function loadSession(
	options: {
		modelFallbackMessage?: string;
		titleRuntime?: ModelRuntime;
		subagent?: SubagentRuntimeOptions;
		sessionHost?: ExtensionSessionHost;
		shutdownDuringBind?: boolean;
		diagnostics?: AgentSessionRuntimeDiagnostic[];
		setup?: (sessionManager: SessionManager) => void;
		activeTools?: string[];
		model?: { id: string; provider: string };
		presetsEnabled?: boolean;
		configMode?: string;
		sandboxSupported?: boolean;
		toolSources?: Record<string, string>;
		toolPaths?: Record<string, string>;
	} = {},
) {
	const sessionManager = SessionManager.inMemory(cwd);
	options.setup?.(sessionManager);
	vi.spyOn(SessionManager, "create").mockReturnValue(sessionManager);
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const emit = (event: AgentSessionEvent) => {
		for (const listener of listeners) listener(event);
	};
	const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
	const diagnostics: ResourceDiagnostic[] = [];
	const reload = vi.fn(async () => undefined);
	const bindExtensions = vi.fn(async (_bindings: Parameters<AgentSession["bindExtensions"]>[0]) => {
		if (!options.titleRuntime) emit({ type: "session_info_changed", name: "Set during bind" });
		if (options.shutdownDuringBind) _bindings.shutdownHandler?.();
	});
	let activeTools = options.activeTools ?? ["read", "custom"];
	const setActiveToolsByName = vi.fn((names: string[]) => {
		activeTools = names;
	});
	const runtime = {
		cwd,
		services: { settingsManager },
		session: {
			_beforeToolCall: async () => undefined,
			sessionId: sessionManager.getSessionId(),
			model: options.model,
			getActiveToolNames: () => activeTools,
			setActiveToolsByName,
			sessionManager,
			subscribe(listener: (event: AgentSessionEvent) => void) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			bindExtensions,
			reload,
			resourceLoader: {
				getExtensions: () => ({ extensions: [], errors: [] }),
				getSkills: () => ({ diagnostics }),
				getPrompts: () => ({ diagnostics: [] }),
				getThemes: () => ({ diagnostics: [] }),
			},
			getToolDefinition: () => undefined,
			extensionRunner: {
				createCommandContext: () => ({}),
				resolveToolRenderers: () => undefined,
				getMessageRenderer: () => undefined,
				getEntryRenderer: () => undefined,
				getCommandDiagnostics: () => [],
				getShortcutDiagnostics: () => [],
			},
			getAllTools: () =>
				Object.entries(options.toolSources ?? {}).map(([name, source]) => ({
					name,
					sourceInfo: { source, path: options.toolPaths?.[name] },
				})),
			getAvailableThinkingLevels: () => ["off"],
			getContextUsage: () => undefined,
		},
		diagnostics: options.diagnostics ?? [],
		modelFallbackMessage: options.modelFallbackMessage,
		takeUnreportedDiagnostics: vi
			.fn()
			.mockReturnValueOnce(options.diagnostics ?? [])
			.mockReturnValue([]),
	};
	// The SDK classes are nominal. The fake implements the runtime surface used by load and these events.
	vi.mocked(createAgentSessionRuntime).mockResolvedValueOnce(runtime as unknown as AgentSessionRuntime);
	let trustStatus: ProjectTrustStatus = "undecided";
	const settings = new ArgonSettingsStore("/argon", undefined, {
		supported: options.sandboxSupported ?? true,
		mechanism: "seatbelt",
	});
	if (options.presetsEnabled === false)
		vi.spyOn(settings, "get").mockReturnValue({ ...settings.get(), presetsEnabled: false });
	const agentConfigStore = new AgentConfigStore("/argon");
	vi.spyOn(agentConfigStore, "get").mockImplementation((modes) =>
		resolveAgentConfig({ mode: options.configMode ?? "classic" }, modes),
	);
	const managed = await ManagedSession.load(
		options.subagent ? { kind: "subagent", config: options.subagent } : { kind: "new", cwd },
		{
			agentDir: "/agent",
			sessionHost: options.sessionHost,
			modelRuntime: options.titleRuntime ?? ({} as ModelRuntime),
			settings,
			agentConfigStore,
			resolveProjectTrust: async () => ({ trusted: trustStatus === "trusted", info: { status: trustStatus } }),
		},
	);
	const events: SessionEventEnvelope[] = [];
	managed.subscribe((event) => events.push(event));
	const bindings = bindExtensions.mock.calls[0]![0];
	return {
		managed,
		setActiveToolsByName,
		emit,
		events,
		diagnostics,
		reload,
		settingsManager,
		settings,
		bindings,
		session: runtime.session as Record<string, unknown>,
		sessionManager,
		agentConfigStore,
		setTrustStatus: (status: ProjectTrustStatus) => {
			trustStatus = status;
		},
	};
}

it("titles the first real user input, excluding image hints and template expansion", async () => {
	const completeSimple = vi
		.fn()
		.mockResolvedValue({ stopReason: "stop", content: [{ type: "text", text: "Sidebar" }] });
	const { managed, session, emit, sessionManager } = await loadSession({
		titleRuntime: { completeSimple } as unknown as ModelRuntime,
	});
	const model = { provider: "test", id: "main" } as NonNullable<ReturnType<ModelRuntime["getModel"]>>;
	session.setSessionName = vi.fn();
	session.prompt = async (text: string) => {
		const message = {
			role: "user" as const,
			content: text ? "expanded template" : "image resize hints",
			timestamp: Date.now(),
		};
		emit({ type: "message_start", message });
		emit({ type: "message_end", message });
		sessionManager.appendMessage(message);
		managed.onMainRequestRoute(model);
	};
	await managed.prompt({ clientMessageId: "image", text: "", images: [{ mimeType: "image/png", data: "AAAA" }] });
	expect(completeSimple).not.toHaveBeenCalled();
	await managed.prompt({ clientMessageId: "text", text: "Fix sidebar" });
	await vi.waitFor(() => expect(session.setSessionName).toHaveBeenCalledWith("Sidebar"));
	expect(completeSimple).toHaveBeenCalledTimes(1);
	expect(completeSimple.mock.calls[0]?.[1].messages[0].content[0].text).toBe(
		"<user_request>\nFix sidebar\n</user_request>",
	);
});

describe("ManagedSession trust and diagnostics", () => {
	it("defers reload until the run settles and applies the latest decision", async () => {
		const { managed, emit, events, reload, settingsManager, setTrustStatus } = await loadSession();
		// The mocked runtime skips the factory; establish the initial applied trust.
		await managed.refreshProjectTrust();
		reload.mockClear();
		events.length = 0;
		emit({ type: "agent_start" });
		setTrustStatus("untrusted");
		await managed.refreshProjectTrust();
		setTrustStatus("trusted");
		await managed.refreshProjectTrust();
		emit({ type: "agent_end", messages: [], willRetry: true });
		expect(reload).not.toHaveBeenCalled();
		expect(settingsManager.isProjectTrusted()).toBe(false);

		emit({ type: "agent_settled", aborted: true });
		await vi.waitFor(() => expect(managed.snapshot().state.projectTrust?.status).toBe("trusted"));
		expect(settingsManager.isProjectTrusted()).toBe(true);
		expect(reload).toHaveBeenCalledTimes(1);
		expect(events.map(({ event }) => event.type)).toEqual(["run_started", "run_settled", "project_trust_changed"]);
	});

	it("defers MCP config reloads until settle and coalesces edits with the same trust decision", async () => {
		const { managed, emit, reload } = await loadSession();
		await managed.refreshProjectTrust();
		reload.mockClear();
		emit({ type: "agent_start" });
		await managed.refreshProjectTrust(true);
		await managed.refreshProjectTrust(true);
		emit({ type: "agent_end", messages: [], willRetry: true });
		expect(reload).not.toHaveBeenCalled();
		expect(managed.configRefreshPending).toBe(true);
		emit({ type: "agent_settled", aborted: false });
		await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
		await vi.waitFor(() => expect(managed.configRefreshPending).toBe(false));
	});
	it("keeps a failed configuration reload pending and allows retry", async () => {
		const { managed, reload } = await loadSession();
		await managed.refreshProjectTrust();
		reload.mockRejectedValueOnce(new Error("reload failed"));
		await expect(managed.refreshProjectTrust(true)).rejects.toThrow("reload failed");
		expect(managed.configRefreshPending).toBe(true);
		await managed.refreshProjectTrust(true);
		expect(managed.configRefreshPending).toBe(false);
	});
	it("publishes trust status changes without reloading when the effective trust is unchanged", async () => {
		const { managed, events, reload, setTrustStatus } = await loadSession();
		await managed.refreshProjectTrust();
		reload.mockClear();
		events.length = 0;

		setTrustStatus("untrusted");
		await managed.refreshProjectTrust();

		expect(reload).not.toHaveBeenCalled();
		expect(events.map(({ event }) => event)).toEqual([
			{ type: "project_trust_changed", trust: { status: "untrusted" } },
		]);
	});

	it("replaces resource diagnostics on reload and keeps model and extension diagnostics", async () => {
		const { managed, events, bindings, diagnostics } = await loadSession({
			modelFallbackMessage: "Could not restore model",
			diagnostics: [{ type: "error", message: "Initial resource error" }],
		});
		expect(managed.snapshot().state.diagnostics).toMatchObject([
			{ level: "error", source: "resources", message: "Initial resource error" },
			{ level: "warning", source: "model", message: "Could not restore model" },
		]);
		bindings.onError?.({ extensionPath: "/extension.ts", event: "test", error: "Broken handler" });
		expect(events.at(-1)?.event).toMatchObject({ type: "notification", level: "error" });
		diagnostics.push({ type: "collision", message: "Duplicate skill", path: "/skill.md" });
		await bindings.commandContextActions?.reload();
		const after = managed.snapshot().state.diagnostics;
		expect(after).toMatchObject([
			{ source: "model" },
			{ source: "extension", level: "error", path: "/extension.ts" },
			{ source: "resources", level: "warning", message: "Duplicate skill", path: "/skill.md" },
		]);
		events.length = 0;
		await bindings.commandContextActions?.reload();
		expect(managed.snapshot().state.diagnostics).toBe(after);
		expect(events).toEqual([]);
	});

	it("keeps the newest 100 diagnostics", async () => {
		const { managed, bindings } = await loadSession();
		for (let i = 0; i < 101; i++) {
			bindings.onError?.({ extensionPath: "/extension.ts", event: "test", error: `Error ${i}` });
		}
		const { diagnostics } = managed.snapshot().state;
		expect(diagnostics).toHaveLength(100);
		expect(diagnostics[0]?.message).toBe("Extension error in /extension.ts: Error 1");
		expect(diagnostics.at(-1)?.message).toBe("Extension error in /extension.ts: Error 100");
	});
});

describe("ManagedSession diagnostics, notifications and approvals", () => {
	it("folds repeated extension errors and clears everything but resource problems", async () => {
		const { managed, bindings } = await loadSession({ diagnostics: [{ type: "error", message: "Resource error" }] });
		for (let i = 0; i < 3; i++) bindings.onError?.({ extensionPath: "/e.ts", event: "test", error: "Same" });
		bindings.onError?.({ extensionPath: "/e.ts", event: "test", error: "Other" });
		expect(managed.snapshot().state.diagnostics).toMatchObject([
			{ source: "resources", message: "Resource error" },
			{ source: "extension", message: "Extension error in /e.ts: Same", count: 3 },
			{ source: "extension", message: "Extension error in /e.ts: Other" },
		]);
		managed.clearDiagnostics();
		expect(managed.snapshot().state.diagnostics).toMatchObject([{ source: "resources", message: "Resource error" }]);
		expect(managed.snapshot().state.diagnostics).toHaveLength(1);
	});

	it("hands notifications sent while no client was attached to the first client snapshot", async () => {
		const { managed, bindings } = await loadSession();
		bindings.uiContext?.notify("Set up the session", "info");
		expect(managed.clientSnapshot().notifications).toEqual([
			{ type: "notification", level: "info", message: "Set up the session" },
		]);
		expect(managed.clientSnapshot().notifications).toBeUndefined();
		const unsubscribe = managed.subscribeClient(() => {});
		bindings.uiContext?.notify("Seen live", "info");
		unsubscribe();
		expect(managed.clientSnapshot().notifications).toBeUndefined();
	});

	it("clears only replayed notifications from later snapshots", async () => {
		const { managed, bindings } = await loadSession();
		bindings.uiContext?.notify("Replayed", "info");
		const throughSeq = managed.snapshot().seq;
		bindings.uiContext?.notify("Still pending", "info");
		managed.markDelivered(throughSeq);
		expect(managed.clientSnapshot().notifications?.map((event) => event.message)).toEqual(["Still pending"]);
	});

	it("disposes and clears widgets on each reload while keeping the bridge usable", async () => {
		const { managed, bindings, reload, events } = await loadSession();
		const ui = bindings.uiContext!;
		const dispose = vi.fn();
		const mount = () => {
			ui.setWidget("plain", ["text"]);
			ui.setWidget("component", () => ({ render: () => ["component"], invalidate() {}, dispose }));
		};
		mount();
		reload.mockImplementation(async () => {
			expect(managed.snapshot().state.widgets).toEqual([]);
			mount();
		});
		await bindings.commandContextActions?.reload();
		await bindings.commandContextActions?.reload();
		expect(dispose).toHaveBeenCalledTimes(2);
		expect(managed.snapshot().state.widgets).toHaveLength(2);
		expect(events.filter(({ event }) => event.type === "widget_changed" && !event.widget)).toHaveLength(4);
		ui.setWidget("component", undefined);
	});

	it("retries shutdown requested during initial bind after registration", async () => {
		const shutdown = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
		const { managed } = await loadSession({
			shutdownDuringBind: true,
			sessionHost: { shutdown, createSession: vi.fn(), openSession: vi.fn(), announce: vi.fn() },
		});
		expect(shutdown).toHaveBeenCalledTimes(1);
		managed.resumeAfterRegister();
		expect(shutdown).toHaveBeenCalledTimes(2);
		managed.resumeAfterRegister();
		expect(shutdown).toHaveBeenCalledTimes(2);
	});

	it("keeps text and component widgets and the working message in the state", async () => {
		const { managed, bindings } = await loadSession();
		const ui = bindings.uiContext!;
		ui.setWidget("plain", ["\u001b[1mBold\u001b[0m", "two"]);
		let text = "first";
		let requestRender: (() => void) | undefined;
		ui.setWidget(
			"component",
			(tui) => {
				requestRender = () => (tui as { requestRender(): void }).requestRender();
				return { render: (width: number) => [`${text} @${width}`], invalidate() {} };
			},
			{ placement: "belowEditor" },
		);
		ui.setWorkingMessage("Indexing");
		expect(managed.snapshot().state.widgets).toEqual([
			{ key: "plain", lines: ["Bold", "two"], placement: "aboveEditor" },
			{ key: "component", lines: ["first @100"], placement: "belowEditor" },
		]);
		expect(managed.snapshot().state.workingMessage).toBe("Indexing");
		text = "second";
		requestRender?.();
		await vi.waitFor(() => expect(managed.snapshot().state.widgets[1]?.lines).toEqual(["second @100"]));
		ui.setWidget("plain", undefined);
		expect(managed.snapshot().state.widgets.map((w) => w.key)).toEqual(["component"]);
	});

	it("stores allow-for-session choices and denied calls in the session file", async () => {
		type Check = { checkToolCall(check: unknown): Promise<unknown> };
		const check = (managed: unknown, toolCallId: string, toolName = "extension_tool") =>
			(managed as Check).checkToolCall({ toolCallId, toolName, input: { command: "make" }, signal: undefined });
		const answer = async (managed: ManagedSession, response: Parameters<ManagedSession["respond"]>[1]) => {
			await vi.waitFor(() => expect(managed.snapshot().state.pendingInteractions).toHaveLength(1));
			managed.respond(managed.snapshot().state.pendingInteractions[0]!.id, response);
		};
		const first = await loadSession();
		const allowed = check(first.managed, "t1");
		await answer(first.managed, { decision: "allow_session" });
		await expect(allowed).resolves.toEqual({ allow: true });
		await expect(check(first.managed, "t2")).resolves.toEqual({ allow: true });
		const denied = check(first.managed, "t3", "custom");
		await answer(first.managed, { decision: "deny", reason: "not now" });
		await expect(denied).resolves.toEqual({ allow: false, reason: "Denied by user: not now" });

		const custom = first.sessionManager
			.getEntries()
			.flatMap((e) => (e.type === "custom" ? [{ type: e.customType, data: e.data }] : []));
		expect(custom).toEqual([
			{ type: "argon.plan_mode_available", data: { available: true } },
			{ type: "argon.session_allow", data: { tool: "extension_tool" } },
			{ type: "argon.tool_blocked", data: { toolCallId: "t3", reason: "Denied by user: not now" } },
		]);

		const reopened = await loadSession({
			setup: (sessionManager) => {
				for (const entry of custom) sessionManager.appendCustomEntry(entry.type, entry.data);
			},
		});
		await expect(check(reopened.managed, "t4")).resolves.toEqual({ allow: true });
		expect(reopened.managed.snapshot().state.pendingInteractions).toEqual([]);
	});
});

describe("ManagedSession editMessage", () => {
	it("resends the original message's images with the edited text", async () => {
		const { managed, session, sessionManager } = await loadSession();
		const image = { type: "image", data: "aW1n", mimeType: "image/png" } as const;
		const entryId = sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: "what is this?" }, image],
			timestamp: 1,
		});
		const navigateTree = vi.fn(async () => ({ cancelled: false }));
		const prompt = vi.fn(async (_text: string, options: { preflightResult?: (d: "started") => void }) => {
			options.preflightResult?.("started");
		});
		Object.assign(session, { navigateTree, prompt, isStreaming: false });

		await expect(managed.editMessage({ itemId: entryId, text: "and now?", clientMessageId: "c1" })).resolves.toBe(
			"started",
		);
		expect(navigateTree).toHaveBeenCalledWith(entryId, {});
		expect(prompt).toHaveBeenCalledWith(
			"and now?",
			expect.objectContaining({ images: [{ type: "image", data: "aW1n", mimeType: "image/png" }] }),
		);
	});

	it("sends no images when the original message had none", async () => {
		const { managed, session, sessionManager } = await loadSession();
		const entryId = sessionManager.appendMessage({ role: "user", content: "plain", timestamp: 1 });
		const prompt = vi.fn(async (_text: string, options: { preflightResult?: (d: "started") => void }) => {
			options.preflightResult?.("started");
		});
		Object.assign(session, { navigateTree: vi.fn(async () => ({ cancelled: false })), prompt, isStreaming: false });

		await managed.editMessage({ itemId: entryId, text: "edited", clientMessageId: "c2" });
		expect(prompt).toHaveBeenCalledWith("edited", expect.objectContaining({ images: undefined }));
	});
});

describe("ManagedSession continueTurn", () => {
	const assistant = (stopReason: "error" | "aborted" | "stop", errorMessage = "API error\nmore details") => ({
		role: "assistant" as const,
		api: "openai-responses" as const,
		provider: "openai",
		model: "test-model",
		content: [],
		stopReason,
		errorMessage,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 1,
	});

	it("continues once with a hidden message and preserves the branch and tool results", async () => {
		const { managed, session, sessionManager } = await loadSession();
		sessionManager.appendMessage({ role: "user", content: "work", timestamp: 1 });
		sessionManager.appendMessage({
			...assistant("stop"),
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: "tool", name: "bash", arguments: {} }],
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "tool",
			toolName: "bash",
			content: [{ type: "text", text: "changed file" }],
			isError: false,
			timestamp: 2,
		});
		sessionManager.appendMessage(assistant("error"));
		const branch = sessionManager.getBranch();
		const sendCustomMessage = vi.fn(async (_message: unknown, _options: unknown) => {});
		const navigateTree = vi.fn();
		Object.assign(session, { sendCustomMessage, navigateTree, isStreaming: false });
		const params = { clientMessageId: "continue-1" };
		await expect(Promise.all([managed.continueTurn(params), managed.continueTurn(params)])).resolves.toEqual([
			"started",
			"started",
		]);
		expect(sendCustomMessage).toHaveBeenCalledOnce();
		expect(sendCustomMessage).toHaveBeenCalledWith(
			{
				customType: "argon.continue",
				content:
					"<system-reminder>The previous model request was interrupted (API error). Continue the task from where you left off. Changes already made by earlier tool calls in this turn are still in place; check the current state before redoing anything.</system-reminder>",
				display: false,
			},
			{ triggerTurn: true },
		);
		expect(navigateTree).not.toHaveBeenCalled();
		expect(sessionManager.getBranch()).toEqual(branch);
	});

	it("rejects when the last user or assistant message is not a failure", async () => {
		const { managed, sessionManager } = await loadSession();
		sessionManager.appendMessage(assistant("stop"));
		await expect(managed.continueTurn({ clientMessageId: "one" })).rejects.toThrow("Nothing to continue");
		sessionManager.appendMessage(assistant("error"));
		sessionManager.appendMessage({ role: "user", content: "new", timestamp: 2 });
		await expect(managed.continueTurn({ clientMessageId: "two" })).rejects.toThrow("Nothing to continue");
	});

	it("rejects while running and supports aborted messages", async () => {
		const { managed, session, sessionManager } = await loadSession();
		sessionManager.appendMessage(assistant("aborted"));
		const sendCustomMessage = vi.fn(async (_message: unknown, _options: unknown) => {});
		Object.assign(session, { sendCustomMessage, isStreaming: true });
		await expect(managed.continueTurn({ clientMessageId: "one" })).rejects.toThrow(
			"Wait for the current turn to finish",
		);
		Object.assign(session, { isStreaming: false });
		await expect(managed.continueTurn({ clientMessageId: "one" })).resolves.toBe("started");
		expect(sendCustomMessage.mock.calls[0]?.[0]).toEqual(
			expect.objectContaining({
				content: expect.stringContaining("(stopped by the user)"),
			}),
		);
	});
});

describe("ManagedSession event translation", () => {
	it.each(["idle", "busy", "abort", "error"] as const)(
		"delivers a background shell exit once at the right boundary: %s",
		async (mode) => {
			const { managed, session, emit, sessionManager, events } = await loadSession();
			const sendCustomMessage = vi.fn(async () => {});
			Object.assign(session, { isIdle: true, isStreaming: false, sendCustomMessage, abort: vi.fn() });
			vi.useFakeTimers();
			try {
				emit({ type: "agent_start" });
				const tool = { toolName: "exec_command", toolCallId: "script/1", parentToolCallId: "script" };
				emit({ type: "tool_execution_start", ...tool, args: { cmd: "watch" } });
				const pending = Promise.withResolvers<{ exitCode: number }>();
				const { execSessions } = managed as unknown as { execSessions: ExecSessionManager };
				const run = vi.fn((_signal: AbortSignal) => pending.promise);
				const start = execSessions.start(run, { yield_time_ms: 1 }, undefined, {
					toolCallId: tool.toolCallId,
					cmd: "watch",
				});
				await vi.advanceTimersByTimeAsync(250);
				const result = await start;
				emit({
					type: "tool_execution_end",
					...tool,
					isError: false,
					durationMs: 250,
					result: { content: [], details: result },
				});
				if (mode === "busy") session.isStreaming = true;
				else {
					if (mode === "abort") await managed.abort();
					if (mode === "error") {
						const message = fauxAssistantMessage([], { stopReason: "error", errorMessage: "failed" });
						emit({ type: "message_start", message });
						emit({ type: "message_end", message });
					}
					emit({ type: "agent_settled", aborted: mode === "abort" });
				}
				expect(run.mock.calls[0]![0].aborted).toBe(false);
				expect(events.some(({ event }) => event.type === "exec_process" && event.process.status === "stopped")).toBe(
					false,
				);
				expect(managed.snapshot().state.tools["script/1"]?.process?.status).toBe("running");
				expect(managed.isListedRunning).toBe(mode === "busy");
				pending.resolve({ exitCode: 3 });
				await vi.advanceTimersByTimeAsync(0);
				expect(managed.snapshot().state.tools["script/1"]?.process).toMatchObject({ status: "failed", exitCode: 3 });
				expect(sessionManager.getBranch().at(-1)).toMatchObject({ type: "custom", customType: "argon.exec_process" });
				expect(sendCustomMessage).not.toHaveBeenCalled();
				const paused = mode === "abort" || mode === "error";
				expect(managed.hasPendingContinuation).toBe(!paused);
				if (mode !== "idle") {
					await vi.advanceTimersByTimeAsync(500);
					expect(sendCustomMessage).not.toHaveBeenCalled();
					if (paused) {
						session.isStreaming = true;
						emit({ type: "agent_start" });
					}
					emit({ type: "turn_end", message: { role: "user", content: "test", timestamp: 1 }, toolResults: [] });
				}
				await vi.advanceTimersByTimeAsync(500);
				expect(sendCustomMessage).toHaveBeenCalledOnce();
				expect(sendCustomMessage).toHaveBeenCalledWith(
					expect.objectContaining({ display: false, content: expect.stringContaining('"exit_code":3') }),
					{ triggerTurn: true, deliverAs: "steer" },
				);
				expect(managed.hasPendingContinuation).toBe(false);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("restores persisted process exits and hides shell briefings on load", async () => {
		const process = { id: 2, startedAt: 1, status: "exited", output: "done", durationMs: 20, exitCode: 0 };
		const { managed } = await loadSession({
			setup(sm) {
				sm.appendCustomMessageEntry("argon.exec_briefing", "Background shells in this session:", false);
				sm.appendMessage(fauxAssistantMessage(fauxToolCall("exec_command", { cmd: "watch" }, { id: "shell" })));
				sm.appendCustomEntry("argon.exec_process", { toolCallId: "shell", process });
			},
		});
		expect(managed.snapshot().state.tools.shell?.process).toEqual(process);
		expect(managed.snapshot().state.items.map((item) => item.kind)).toEqual(["assistant"]);
	});

	it.each([false, true])(
		"tracks running shells across branches without recording exits there (user stop: %s)",
		async (stop) => {
			const { managed, session, emit, sessionManager, events } = await loadSession();
			const sendCustomMessage = vi.fn(async () => {});
			Object.assign(session, { isIdle: true, isStreaming: false, sendCustomMessage });
			const internal = managed as unknown as {
				execSessions: ExecSessionManager;
				rebuildState(): void;
				resetFromSession(rebuildSubagents: boolean): void;
			};
			const manager = internal.execSessions;
			const root = sessionManager.appendMessage({ role: "user", content: "start", timestamp: 1 });
			sessionManager.appendMessage(
				fauxAssistantMessage(fauxToolCall("exec_command", { cmd: "watch" }, { id: "shell" })),
			);
			const pending = Promise.withResolvers<{ exitCode: number }>();
			vi.useFakeTimers();
			try {
				const start = manager.start(
					(_signal, send) => {
						send(Buffer.from("ready"));
						return pending.promise;
					},
					{ yield_time_ms: 1 },
					undefined,
					{ toolCallId: "shell", cmd: "watch" },
				);
				await vi.advanceTimersByTimeAsync(250);
				const { session_id: id } = await start;
				const running = [{ id, cmd: "watch", exitCode: undefined }];
				expect(manager.takeBriefing()).toEqual(running);
				expect(manager.takeBriefing()).toBeUndefined();
				for (const reset of [() => internal.resetFromSession(false), () => internal.rebuildState()]) {
					reset();
					expect(managed.snapshot().state.tools.shell?.process).toMatchObject({
						status: "running",
						id,
						output: "ready",
					});
					expect(manager.takeBriefing()).toEqual(running);
				}
				emit({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false } as AgentSessionEvent);
				expect(manager.takeBriefing()).toEqual(running);
				sessionManager.branch(root);
				internal.rebuildState();
				expect(managed.snapshot().state.tools.shell).toBeUndefined();
				expect(managed.snapshot().state.processes).toEqual([
					{ id, command: "watch", toolCallId: "shell", startedAt: expect.any(Number) },
				]);
				expect(manager.takeBriefing()).toEqual(running);
				if (stop) managed.stopProcess(id!);
				pending.resolve({ exitCode: 0 });
				await vi.advanceTimersByTimeAsync(0);
				expect(managed.snapshot().state.processes).toEqual([]);
				expect(manager.takeBriefing()).toEqual(stop ? undefined : [{ id, cmd: "watch", exitCode: 0 }]);
				expect(events.at(-1)?.event).toMatchObject({
					type: "exec_process",
					toolCallId: "shell",
					command: "watch",
					process: { status: stop ? "stopped" : "exited" },
				});
				expect(
					sessionManager
						.getBranch()
						.some((entry) => entry.type === "custom" && entry.customType === "argon.exec_process"),
				).toBe(false);
				await vi.advanceTimersByTimeAsync(250);
				expect(sendCustomMessage).toHaveBeenCalledTimes(stop ? 0 : 1);
				expect(manager.takeBriefing()).toBeUndefined();
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it("subscribes before binding and keeps the run active until agent_settled", async () => {
		const { managed, emit, events } = await loadSession();
		const initial = managed.snapshot();
		expect(initial.state.name).toBe("Set during bind");

		emit({ type: "agent_start" });
		expect(managed.snapshot().state.status).toBe("running");
		emit({ type: "agent_end", messages: [], willRetry: true });
		expect(managed.snapshot().state.status).toBe("running");
		emit({ type: "agent_settled", aborted: true });

		expect(events).toEqual([
			{ sessionId: managed.sessionId, seq: initial.seq + 1, event: { type: "run_started" } },
			{
				sessionId: managed.sessionId,
				seq: initial.seq + 2,
				event: { type: "run_settled", aborted: true, outcome: "error" },
			},
		]);
		expect(managed.snapshot().state.status).toBe("idle");
		expect(managed.eventsSince(initial.seq)).toEqual(events);
	});

	it("tracks lastRunOutcome for completed and failed runs and clears on next run_started", async () => {
		const { managed, emit } = await loadSession();
		const base = {
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "test-model",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			timestamp: Date.now(),
		} as const;

		emit({ type: "agent_start" });
		const okAssistant = {
			...base,
			content: [{ type: "text" as const, text: "Done" }],
			stopReason: "stop" as const,
		};
		emit({ type: "message_start", message: okAssistant });
		emit({ type: "message_end", message: okAssistant });
		emit({ type: "agent_settled", aborted: false });
		expect(managed.lastRunOutcome).toBe("completed");

		emit({ type: "agent_start" });
		expect(managed.lastRunOutcome).toBeUndefined();

		const failedAssistant = {
			...base,
			content: [],
			stopReason: "error" as const,
			errorMessage: "API error",
		};
		emit({ type: "message_start", message: failedAssistant });
		emit({ type: "message_end", message: failedAssistant });
		emit({ type: "agent_settled", aborted: false });
		expect(managed.lastRunOutcome).toBe("error");
	});

	it("streams assistant text and replaces the same item on message_end", async () => {
		const { managed, emit, events } = await loadSession();
		const message = {
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "test-model",
			timestamp: 42,
			content: [],
			stopReason: "stop",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		} as const;
		const partial = { ...message, content: [{ type: "text" as const, text: "Hel" }] };
		emit({ type: "message_start", message: { ...message, content: [] } });
		const itemId = managed.snapshot().state.items[0]?.id;
		expect(itemId).toBeDefined();
		emit({
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hel", partial },
		});
		expect(managed.snapshot().state.items).toMatchObject([
			{ id: itemId, streaming: true, blocks: [{ type: "text", text: "Hel" }] },
		]);

		const finalBlock = { type: "text" as const, text: "Hello" };
		emit({ type: "message_end", message: { ...message, content: [finalBlock] } });

		expect(events.map(({ event }) => event)).toMatchObject([
			{ type: "item_added", item: { id: itemId, streaming: true, blocks: [] } },
			{ type: "assistant_delta", itemId, contentIndex: 0, blockType: "text", delta: "Hel" },
			{ type: "item_replaced", item: { id: itemId, streaming: false, blocks: [finalBlock] } },
		]);
		expect(managed.snapshot().state.items).toMatchObject([{ id: itemId, streaming: false, blocks: [finalBlock] }]);
	});

	it("describes history and completed live tool calls using the current tool sources", async () => {
		const block = { type: "toolCall", id: "history", name: "read", arguments: { path: "note.txt" } } as const;
		const message = {
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "test-model",
			timestamp: 42,
			content: [block],
			stopReason: "toolUse",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		} satisfies Extract<AgentSessionEvent, { type: "message_end" }>["message"];
		const toolSources: Record<string, string> = { read: "builtin" };
		const { managed, emit, events, bindings } = await loadSession({
			setup: (sessionManager) => sessionManager.appendMessage(message),
			toolSources,
		});
		const display = { kind: "file_read", title: "read", path: "note.txt", summary: "note.txt" };
		const expected = { type: "toolCall", name: "read", args: block.arguments, display };
		expect(managed.snapshot().state.items).toMatchObject([
			{ blocks: [{ ...expected, toolCallId: "history", source: "builtin" }] },
		]);

		toolSources.read = "npm:test-extension";
		await bindings.commandContextActions?.reload();
		const live = { ...message, content: [{ ...block, id: "live" }] };
		emit({ type: "message_start", message: { ...live, content: [] } });
		emit({
			type: "message_update",
			message: live,
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: live },
		});
		const streaming = managed.snapshot().state.items.at(-1);
		expect(streaming).toMatchObject({ streaming: true, blocks: [{ type: "toolCall", toolCallId: "live" }] });
		expect(streaming?.kind === "assistant" && streaming.blocks[0]).not.toHaveProperty("display");
		expect(streaming?.kind === "assistant" && streaming.blocks[0]).not.toHaveProperty("source");

		emit({ type: "message_end", message: live });
		expect(events.at(-1)?.event).toMatchObject({
			type: "item_replaced",
			item: { blocks: [{ ...expected, toolCallId: "live", source: "npm:test-extension" }] },
		});

		delete toolSources.read;
		const removed = { ...live, content: [{ ...block, id: "removed" }] };
		emit({ type: "message_start", message: { ...removed, content: [] } });
		emit({ type: "message_end", message: removed });
		const item = managed.snapshot().state.items.at(-1);
		expect(item?.kind === "assistant" && item.blocks[0]).toStrictEqual({
			...expected,
			toolCallId: "removed",
		});
	});

	it("translates top-level tool events and nested tool events without disturbing the run", async () => {
		const { managed, emit, events } = await loadSession({ toolSources: { edit: "builtin" } });
		emit({ type: "agent_start" });
		events.length = 0;
		const args = { path: "note.txt" };
		const partialResult = { content: [{ type: "text", text: "Editing" }] };
		const result = {
			content: [
				{ type: "text", text: "Edited" },
				{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
			],
			details: { diff: "+1 updated" },
		};
		const toolEvents = [
			{ type: "tool_execution_start", toolCallId: "t1", toolName: "edit", args },
			{ type: "tool_execution_update", toolCallId: "t1", toolName: "edit", args, partialResult },
			{ type: "tool_execution_end", toolCallId: "t1", toolName: "edit", isError: false, durationMs: 23, result },
		] satisfies AgentSessionEvent[];
		for (const event of toolEvents) {
			emit({ ...event, toolCallId: "t1/1", parentToolCallId: "t1" });
			emit(event);
		}

		expect(events.map(({ event }) => event)).toEqual([
			{
				type: "tool_started",
				toolCallId: "t1/1",
				parentToolCallId: "t1",
				name: "edit",
				args,
				source: "builtin",
				display: {
					kind: "file_change",
					title: "edit",
					summary: "note.txt",
					files: [{ path: "note.txt", op: "update" }],
				},
			},
			{ type: "tool_started", toolCallId: "t1", name: "edit", args },
			{ type: "tool_updated", toolCallId: "t1/1", output: "Editing" },
			{ type: "tool_updated", toolCallId: "t1", output: "Editing" },
			{
				type: "tool_ended",
				toolCallId: "t1/1",
				isError: false,
				output: "Edited",
				imageCount: 1,
				durationMs: 23,
				diffs: [{ path: "note.txt", diff: "+1 updated" }],
			},
			{
				type: "tool_ended",
				toolCallId: "t1",
				isError: false,
				output: "Edited",
				imageCount: 1,
				durationMs: 23,
				diffs: [{ path: "note.txt", diff: "+1 updated" }],
			},
		] satisfies SessionEvent[]);
		expect(Object.keys(managed.snapshot().state.tools)).toEqual(["t1/1", "t1"]);
		expect(managed.getImages({ toolCallId: "t1/1" })).toEqual([{ mimeType: "image/png", data: "aW1hZ2U=" }]);
		expect(managed.snapshot().state.status).toBe("running");
		expect(managed.snapshot().state.items).toEqual([]);
	});
});

describe("session agent config", () => {
	it("enforces mode on load and reload while preserving other active tools", async () => {
		const { managed, session, agentConfigStore, bindings, setActiveToolsByName } = await loadSession({
			activeTools: ["read", "codemode", "custom"],
			configMode: "classic",
		});
		expect(setActiveToolsByName).toHaveBeenCalledWith(["read", "custom"]);
		vi.mocked(agentConfigStore.get).mockImplementation((modes) => resolveAgentConfig({ mode: "codemode_only" }, modes));
		managed.reloadAgentConfig();
		expect(setActiveToolsByName).toHaveBeenLastCalledWith(["read", "custom", "codemode"]);
		session.reload = async () => setActiveToolsByName(["extension"]);
		await bindings.commandContextActions?.reload();
		expect(setActiveToolsByName).toHaveBeenLastCalledWith(["extension", "codemode"]);
	});

	it("defers config reload until the run settles", async () => {
		const { managed, agentConfigStore, emit, setActiveToolsByName } = await loadSession({ configMode: "classic" });
		emit({ type: "agent_start" });
		vi.mocked(agentConfigStore.get).mockImplementation((modes) => resolveAgentConfig({ mode: "codemode" }, modes));
		managed.reloadAgentConfig();
		expect(setActiveToolsByName).not.toHaveBeenCalled();
		emit({ type: "agent_settled", aborted: false });
		expect(setActiveToolsByName).toHaveBeenCalledWith(["read", "custom", "codemode"]);
	});

	it("keeps the running turn's config and runs mode hooks when a new config applies", async () => {
		const activate = vi.fn();
		const deactivate = vi.fn();
		const original = ModeRegistry.prototype.get;
		vi.spyOn(ModeRegistry.prototype, "get").mockImplementation(function (this: ModeRegistry, id) {
			const mode = original.call(this, id);
			return mode
				? { ...mode, activate: (ctx) => activate(mode.id, ctx), deactivate: () => deactivate(mode.id) }
				: undefined;
		});
		const { managed, agentConfigStore, emit } = await loadSession({ configMode: "classic" });
		activate.mockClear();
		emit({ type: "agent_start" });
		vi.mocked(agentConfigStore.get).mockImplementation((modes) => resolveAgentConfig({ mode: "codemode" }, modes));
		managed.reloadAgentConfig();
		expect((managed as unknown as { appliedConfig: { mode: string } }).appliedConfig.mode).toBe("classic");
		expect(activate).not.toHaveBeenCalled();
		emit({ type: "agent_settled", aborted: false });
		expect(deactivate).toHaveBeenCalledWith("classic");
		expect(activate).toHaveBeenCalledWith("codemode", expect.anything());
		expect((managed as unknown as { appliedConfig: { mode: string } }).appliedConfig.mode).toBe("codemode");
	});
});

describe("sandbox permission boundary", () => {
	type Check = { checkToolCall(check: unknown): Promise<unknown> };
	const check = (managed: ManagedSession, input: unknown, toolName = "bash") =>
		(managed as unknown as Check).checkToolCall({ toolCallId: "sandbox-check", toolName, input, signal: undefined });
	const answer = async (managed: ManagedSession, decision: "allow" | "allow_session" | "deny") => {
		await vi.waitFor(() => expect(managed.snapshot().state.pendingInteractions).toHaveLength(1));
		const interaction = managed.snapshot().state.pendingInteractions[0]!;
		managed.respond(interaction.id, { decision });
		return interaction;
	};

	it("only exempts the built-in ask implementation from approval", async () => {
		const { managed } = await loadSession({ toolSources: { ask: "builtin" }, toolPaths: { ask: "builtin:ask" } });
		await expect(check(managed, { prompts: [{ title: "Which?" }] }, "ask")).resolves.toEqual({ allow: true });
		expect(managed.snapshot().state.pendingInteractions).toHaveLength(0);
		for (const source of ["npm:third-party", "builtin"]) {
			const { managed: replaced } = await loadSession({
				toolSources: { ask: source },
				toolPaths: { ask: "/third-party/ask.ts" },
			});
			const pending = check(replaced, {}, "ask");
			expect(await answer(replaced, "deny")).toMatchObject({ kind: "tool_approval", toolName: "ask" });
			await expect(pending).resolves.toMatchObject({ allow: false });
		}
	});

	it("auto-allows sandbox bash but never reuses ordinary bash grants for unsandboxed calls", async () => {
		const { managed, settings } = await loadSession({
			setup(manager) {
				manager.appendCustomEntry("argon.session_allow", { tool: "bash" });
			},
		});
		vi.spyOn(settings, "allows").mockReturnValue(true);
		await expect(check(managed, { command: "make" })).resolves.toEqual({ allow: true });
		const denied = check(managed, { command: "make", dangerouslyDisableSandbox: true });
		expect(await answer(managed, "deny")).toMatchObject({
			kind: "tool_approval",
			unsandboxed: true,
			suggestedRule: undefined,
		});
		await expect(denied).resolves.toMatchObject({ allow: false });
		const allowed = check(managed, { command: "make", dangerouslyDisableSandbox: true });
		await answer(managed, "allow_session");
		await expect(allowed).resolves.toEqual({ allow: true });
		await expect(check(managed, { command: "other", dangerouslyDisableSandbox: true })).resolves.toEqual({
			allow: true,
		});
	});

	it("allows workspace writes and asks for protected reads and writes", async () => {
		const { managed } = await loadSession();
		await expect(check(managed, { path: "/project/new.txt", content: "test" }, "write")).resolves.toEqual({
			allow: true,
		});
		for (const [tool, path] of [
			["write", "/project/.git/config"],
			["read", "~/.npmrc"],
			["grep", "~"],
			["find", "/"],
			["edit", "/outside/file"],
		]) {
			const pending = check(managed, { path }, tool);
			await answer(managed, "deny");
			await expect(pending).resolves.toMatchObject({ allow: false });
		}
	});

	it("allows image output in the workspace and asks for unsafe or missing paths", async () => {
		const { managed } = await loadSession();
		await expect(check(managed, { prompt: "A cat", path: "/project/cat.png" }, "codex_imagegen")).resolves.toEqual({
			allow: true,
		});
		for (const path of ["/outside/cat.png", "/project/.git/cat.png", undefined, 42]) {
			const pending = check(managed, { prompt: "A cat", path }, "codex_imagegen");
			await answer(managed, "deny");
			await expect(pending).resolves.toMatchObject({ allow: false });
		}
	});

	it("checks all patch paths including move destinations and asks on invalid syntax", async () => {
		const { managed } = await loadSession();
		const input = (body: string) => ({ input: `*** Begin Patch\n${body}\n*** End Patch` });
		await expect(check(managed, input("*** Add File: a\n+one\n*** Add File: b\n+two"), "apply_patch")).resolves.toEqual(
			{ allow: true },
		);
		for (const args of [
			input("*** Add File: a\n+one\n*** Add File: /outside/b\n+two"),
			input("*** Update File: a\n*** Move to: /outside/b\n@@\n-old\n+new"),
			{ input: "invalid" },
		]) {
			const pending = check(managed, args, "apply_patch");
			await answer(managed, "deny");
			await expect(pending).resolves.toMatchObject({ allow: false });
		}
	});

	it("full-access mode bypasses approvals even for escalated requests", async () => {
		const { managed } = await loadSession();
		managed.setPermissionMode("full-access");
		await expect(check(managed, { command: "make", sandboxPermissions: "full-access" })).resolves.toEqual({
			allow: true,
		});
	});
});

it("migrates legacy stored ask to workspace-write and allows switching modes even without OS sandbox", async () => {
	const { managed } = await loadSession({
		sandboxSupported: false,
		setup(manager) {
			manager.appendCustomEntry("argon.permission_mode", { mode: "ask" });
		},
	});
	expect(managed.snapshot().state.permissionMode).toBe("workspace-write");
	managed.setPermissionMode("read-only");
	expect(managed.snapshot().state.permissionMode).toBe("read-only");
});

it("keeps edit auto on OpenAI models and ignores legacy policy changes", async () => {
	const { managed, settings, setActiveToolsByName } = await loadSession({
		activeTools: ["read", "edit"],
		model: { provider: "openai", id: "gpt-4o" },
		toolSources: { read: "builtin", edit: "builtin", write: "builtin", apply_patch: "builtin" },
	});
	expect(setActiveToolsByName).toHaveBeenLastCalledWith(["read", "edit", "write"]);
	setActiveToolsByName.mockClear();
	vi.spyOn(settings, "get").mockReturnValue({ ...settings.get(), openaiFeatures: "off" });
	managed.refreshToolSet();
	expect(setActiveToolsByName).not.toHaveBeenCalled();
});

it("adds the compaction notice when compaction ends, once even if entry_appended follows", async () => {
	let manager: SessionManager | undefined;
	const { managed, emit } = await loadSession({
		setup: (sessionManager) => {
			manager = sessionManager;
			sessionManager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
		},
	});
	const kept = manager!.appendMessage({ role: "user", content: "again", timestamp: 2 });
	manager!.appendCompaction("placeholder", kept, 100, { kind: "pi-codex-remote-compaction" }, true);
	const result = { summary: "placeholder", firstKeptEntryId: kept, tokensBefore: 100 };
	emit({ type: "compaction_end", reason: "manual", result, aborted: false, willRetry: false } as AgentSessionEvent);
	const notices = () => managed.snapshot().state.items.filter((item) => item.kind === "notice");
	expect(notices()).toEqual([expect.objectContaining({ variant: "compaction", remoteCheckpoint: true })]);
	const entry = manager!.getBranch().findLast((e) => e.type === "compaction")!;
	emit({ type: "entry_appended", entry } as AgentSessionEvent);
	expect(notices()).toHaveLength(1);
	emit({
		type: "compaction_end",
		reason: "manual",
		result: undefined,
		aborted: false,
		willRetry: false,
		errorMessage: "x",
	} as AgentSessionEvent);
	expect(notices()).toHaveLength(1);
});

it("coalesces TUI replay updates without evicting unrelated events or replaying sequence gaps", async () => {
	const { managed } = await loadSession();
	const emit = (event: SessionEvent) => (managed as unknown as { emit(event: SessionEvent): void }).emit(event);
	const interaction = {
		kind: "tui" as const,
		id: "live",
		createdAt: 1,
		revision: 1,
		view: { mode: "terminal" as const, columns: 100, lines: ["1"] },
	};
	emit({ type: "interaction_requested", interaction });
	const requestedSeq = managed.snapshot().seq;
	emit({ type: "interaction_updated", interaction: { ...interaction, revision: 2 } });
	const removedSeq = managed.snapshot().seq;
	emit({ type: "status_entry", key: "keep", text: "keep" });
	emit({ type: "interaction_updated", interaction: { ...interaction, revision: 3 } });
	expect(managed.eventsSince(requestedSeq)).toBeUndefined();
	expect(managed.eventsSince(removedSeq)?.map((e) => e.event.type)).toEqual(["status_entry", "interaction_updated"]);
	expect(managed.snapshot().state.pendingInteractions).toMatchObject([{ revision: 3 }]);
});

it("emits concrete models with pool provenance, clearing it on a direct selection", async () => {
	const { managed, session } = await loadSession({ model: { provider: "base", id: "m" } });
	session.setModel = async (model: unknown) => {
		session.model = model;
	};
	const runtime = { getModel: (provider: string, id: string) => ({ provider, id }) } as unknown as ModelRuntime;
	await managed.setModel({ provider: "base@a", id: "m" }, runtime, "base");
	expect(managed.snapshot().state.modelPool).toBe("base");
	expect(managed.snapshot().state.model).toEqual({ provider: "base@a", id: "m" });
	await managed.setModel({ provider: "base@b", id: "m" }, runtime);
	expect(managed.snapshot().state.modelPool).toBeUndefined();
});

it("activates the initial mode once after the first reconciliation", async () => {
	const activate = vi.fn();
	const original = ModeRegistry.prototype.get;
	vi.spyOn(ModeRegistry.prototype, "get").mockImplementation(function (this: ModeRegistry, id) {
		const mode = original.call(this, id);
		return mode ? { ...mode, activate } : undefined;
	});
	const { managed } = await loadSession({ activeTools: ["edit"], toolSources: { edit: "builtin" } });
	expect(activate).toHaveBeenCalledTimes(1);
	managed.refreshToolSet();
	expect(activate).toHaveBeenCalledTimes(1);
});

it("does not activate the initial mode when the preset system is off", async () => {
	const activate = vi.fn();
	const original = ModeRegistry.prototype.get;
	vi.spyOn(ModeRegistry.prototype, "get").mockImplementation(function (this: ModeRegistry, id) {
		const mode = original.call(this, id);
		return mode ? { ...mode, activate } : undefined;
	});
	await loadSession({ activeTools: ["edit"], toolSources: { edit: "builtin" }, presetsEnabled: false });
	expect(activate).not.toHaveBeenCalled();
});

it("maps an edit allowlist to the reconciled patch tool for OpenAI subagents", async () => {
	const activate = vi.fn();
	const original = ModeRegistry.prototype.get;
	vi.spyOn(ModeRegistry.prototype, "get").mockImplementation(function (this: ModeRegistry, id) {
		const mode = original.call(this, id);
		return mode ? { ...mode, activate } : undefined;
	});
	const { setActiveToolsByName } = await loadSession({
		model: { provider: "openai", id: "test" },
		activeTools: ["read", "edit", "write"],
		toolSources: { read: "builtin", edit: "builtin", write: "builtin", apply_patch: "builtin" },
		subagent: {
			cwd,
			sessionDir: "/unused",
			parentSessionId: "parent",
			task: "test",
			agent: { name: "test", description: "", tools: ["read", "edit"], systemPrompt: "", source: "builtin" },
			projectTrusted: false,
			permissionMode: "workspace-write",
			policy: { deny: [] },
			systemPromptAppendices: [],
			enableExtensions: true,
			enableMcp: false,
			enableSkills: false,
			parentBroker: new InteractionBroker({ onRequested() {}, onResolved() {} }),
			parentAllowedDomains: new Set(),
		},
	});
	expect(setActiveToolsByName).toHaveBeenLastCalledWith(["read", "edit", "write"]);
	expect(activate).not.toHaveBeenCalled();
});
it("warns once when edit falls back to the only registered patch tool", async () => {
	const { managed, setActiveToolsByName } = await loadSession({
		model: { provider: "anthropic", id: "test" },
		activeTools: [],
		toolSources: { apply_patch: "builtin" },
	});
	managed.refreshToolSet();
	managed.refreshToolSet();
	expect(setActiveToolsByName).toHaveBeenLastCalledWith(["apply_patch"]);
	expect(managed.snapshot().state.diagnostics?.filter((item) => item.message.includes("falling back"))).toHaveLength(1);
});

it("detects user messages in pi history even outside the current branch", async () => {
	const { managed, sessionManager } = await loadSession();
	expect(managed.hasUserMessage()).toBe(false);
	const root = sessionManager.appendCustomEntry("example", {});
	expect(managed.hasUserMessage()).toBe(false);
	sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
	expect(managed.hasUserMessage()).toBe(true);
	sessionManager.branch(root);
	expect(sessionManager.getBranch().some((entry) => entry.type === "message")).toBe(false);
	expect(managed.hasUserMessage()).toBe(true);
});

it("selects mutually exclusive web tools by source and compaction by API", async () => {
	const { managed, settings, session, agentConfigStore, setActiveToolsByName } = await loadSession({
		activeTools: ["read"],
		model: { provider: "other", id: "test" },
		toolSources: { read: "builtin", web_run: "builtin", web_search: "builtin", url_context: "builtin" },
	});
	vi.spyOn(agentConfigStore, "get").mockReturnValue(
		resolveAgentConfig({ mode: "classic", features: { "web-search": true } }),
	);
	const initial = settings.get();
	const get = vi.spyOn(settings, "get").mockReturnValue({ ...initial, webSearch: { mode: "codex" } });
	managed.reloadAgentConfig();
	expect(setActiveToolsByName).toHaveBeenLastCalledWith(["read", "web_run"]);
	get.mockReturnValue({ ...initial, webSearch: { mode: "current" } });
	managed.refreshToolSet();
	expect(setActiveToolsByName).toHaveBeenLastCalledWith(["read", "web_search"]);
	for (const api of ["openai-responses", "azure-openai-responses", "openai-codex-responses", "anthropic-messages"]) {
		session.model = { provider: "other", id: "test", api };
		expect(managed.getModelFeatures().find((f) => f.id === "codex-compact")?.inScope).toBe(
			api !== "anthropic-messages",
		);
	}
});

it("persists a segment before a non-assistant transcript item and starts another", async () => {
	const { managed, emit, sessionManager } = await loadSession();
	const tracker = (managed as unknown as { turnDiffTracker: import("../src/turn-diff.ts").TurnDiffTracker })
		.turnDiffTracker;
	await tracker.before("first", "write", { path: "absent" }, cwd);
	await tracker.after("first");
	emit({ type: "message_start", message: { role: "user", content: [{ type: "text", text: "steer" }], timestamp: 1 } });
	const entries = sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom" && entry.customType === "argon.turn_diff");
	expect(entries).toHaveLength(1);
	await tracker.before("second", "write", { path: "absent" }, cwd);
	await tracker.after("second");
	expect(managed.snapshot().state.turnDiffs?.second?.toolCallIds).toEqual(["second"]);
	expect(
		sessionManager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "argon.turn_diff")
			.length,
	).toBe(1);
});

it("restores persisted turn diffs in the initial snapshot", async () => {
	const diff = { id: "call", toolCallIds: ["call"], files: [{ path: "a", diff: "+1 hi" }] };
	const { managed } = await loadSession({
		setup: (manager) => {
			manager.appendCustomEntry("argon.turn_diff", diff);
		},
	});
	expect(managed.snapshot().state.turnDiffs).toEqual({ call: diff });
	expect(managed.snapshot().state.items).toEqual([]);
});

it("registers the VM call guard before the permission gate", async () => {
	const { sessionManager } = await loadSession();
	const [factory] = vi.mocked(createAgentSessionRuntime).mock.calls.at(-1)!;
	vi.spyOn(SettingsManager, "create").mockReturnValue(SettingsManager.inMemory());
	const stop = new Error("Captured service options");
	vi.mocked(createAgentSessionServices).mockRejectedValueOnce(stop);
	await expect(factory({ cwd, agentDir: "/agent", sessionManager })).rejects.toBe(stop);
	const factories = vi.mocked(createAgentSessionServices).mock.calls.at(-1)![0].resourceLoaderOptions!
		.extensionFactories!;
	const names = factories.map((extension) => extension.name);
	const guardIndex = names.indexOf("argon-vm-call-guard");
	expect(guardIndex).toBeGreaterThanOrEqual(0);
	expect(guardIndex).toBeLessThan(names.indexOf("argon-permissions"));
	// Built-ins load separately, after inline factories: this guard must stay inline.
	expect(factories[guardIndex]).toMatchObject({ hidden: true });
	expect(factories[guardIndex]).not.toHaveProperty("builtin", true);
});
