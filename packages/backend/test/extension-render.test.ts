import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@argon/shared";
import { type AgentSession, type AgentSessionEvent, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { ExtensionRenderer } from "../src/extension-render.ts";
import { InteractionBroker } from "../src/interactions.ts";
import { log } from "../src/log.ts";
import { SessionRegistry } from "../src/registry.ts";
import { ArgonSettingsStore } from "../src/settings.ts";
import { createUIBridge } from "../src/ui-bridge.ts";

vi.mock("../src/magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

it("bounds display lines, preserves ANSI, and catches renderer failures", () => {
	const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
	const renderer = new ExtensionRenderer();
	const component = {
		invalidate() {},
		render: (width: number) => Array.from({ length: 205 }, (_, i) => `\x1b[31m${width}:${i}\x1b[0m`),
	};
	const lines = renderer.render("test", () => component)!;
	expect(lines).toHaveLength(200);
	expect(lines[0]).toBe("\x1b[31m100:5\x1b[0m");
	expect(
		renderer.render("bad", () => {
			throw new Error("fixture");
		}),
	).toBeUndefined();
	expect(
		renderer.render("bad", () => {
			throw new Error("fixture");
		}),
	).toBeUndefined();
	expect(warn).toHaveBeenCalledTimes(1);
	expect(
		renderer.render("render-error", () => ({
			invalidate() {},
			render() {
				throw new Error("component");
			},
		})),
	).toBeUndefined();
});

it("mounts header/footer, redraws on requests/status changes, and disposes replaced components", async () => {
	vi.useFakeTimers();
	const events: SessionEvent[] = [];
	const broker = new InteractionBroker({ onRequested() {}, onResolved() {} });
	const ui = createUIBridge(broker, (event) => events.push(event));
	let request = () => {};
	let label = "first";
	const dispose = vi.fn();
	ui.setHeader((tui, theme) => {
		request = () => tui.requestRender();
		return { invalidate() {}, render: () => [theme.fg("accent", label)], dispose };
	});
	ui.setFooter((_tui, _theme, data) => {
		expect(data.getGitBranch()).toBeNull();
		expect(data.getAvailableProviderCount()).toBe(0);
		data.onBranchChange(() => {})();
		return { invalidate() {}, render: () => [...data.getExtensionStatuses().values()] };
	});
	label = "second";
	request();
	request();
	ui.setStatus("test", "status");
	await vi.advanceTimersByTimeAsync(50);
	expect(events.filter((e) => e.type === "extension_chrome_changed" && e.slot === "header" && e.lines)).toHaveLength(2);
	expect(events).toContainEqual({ type: "extension_chrome_changed", slot: "footer", lines: ["status"] });
	ui.setHeader(undefined);
	expect(dispose).toHaveBeenCalledOnce();
	const count = events.length;
	request();
	await vi.advanceTimersByTimeAsync(100);
	expect(events).toHaveLength(count);
	ui.disposeWidgets();
	expect(events.at(-1)).toEqual({ type: "extension_chrome_changed", slot: "footer" });
});

it("renders real SDK extension tools, resolvers, messages and entries without model requests", async () => {
	const home = await mkdtemp(join(tmpdir(), "argon-display-"));
	const dir = join(home, "agent", "extensions");
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, "display.ts"),
		`
import { Type } from "@sinclair/typebox";
export default function(pi) {
 const component = line => ({ render: () => [line], invalidate() {} });
 pi.registerTool({ name: "display_tool", label: "Display", description: "fixture", parameters: Type.Object({ value: Type.String() }),
  async execute() { return {content: [{type:"text", text:"done"}], details:{}}; },
  renderCall(args, theme, ctx) { ctx.state.value = args.value; if (!ctx.argsComplete || !ctx.executionStarted || ctx.cwd === "") throw Error("context"); return component(theme.fg("accent", "CALL:" + args.value)); },
  renderResult(result, opts, theme, ctx) { return component(theme.fg("success", "RESULT:" + ctx.state.value + ":" + result.content[0].text + ":" + opts.isPartial)); }
 });
 pi.registerTool({ name:"broken_tool", label:"broken", description:"fixture", parameters:Type.Object({}), async execute(){return {content:[],details:{}}}, renderCall(){throw Error("broken renderer")} });
 pi.registerTool({ name:"write", label:"override", description:"fixture", parameters:Type.Object({}), async execute(){return {content:[],details:{}}}, renderCall: () => component("OVERRIDE") });
 pi.registerToolRenderer((name, next) => name === "resolved_tool" ? {renderCall: () => component("RESOLVED")} : next());
 pi.registerMessageRenderer("display_message", msg => component("MESSAGE:" + msg.content));
 pi.registerEntryRenderer("display_entry", entry => component("ENTRY:" + entry.data.value));
 pi.registerCommand("display-fixture", {description:"fixture", handler: async () => {
  pi.sendMessage({customType:"display_message",content:"hello",display:true});
  pi.appendEntry("display_entry", {value:"saved"});
 }});
}`,
	);
	const registry = await SessionRegistry.create({
		agentDir: join(home, "agent"),
		argonHome: home,
		settings: new ArgonSettingsStore(home),
	});
	try {
		const spy = vi.spyOn(SessionManager, "create").mockImplementation((cwd) => SessionManager.inMemory(cwd));
		const managed = await registry.create(home);
		spy.mockRestore();
		const internal = managed as unknown as {
			session: AgentSession;
			handlePiEvent(event: AgentSessionEvent): void;
			rebuildState(): void;
			reload(): Promise<void>;
		};
		const callSpy = vi.spyOn(internal.session.getToolDefinition("display_tool")!, "renderCall");
		const resultSpy = vi.spyOn(internal.session.getToolDefinition("display_tool")!, "renderResult");
		const emitted: SessionEvent[] = [];
		managed.subscribe(({ event }) => emitted.push(event));
		const emit = (event: AgentSessionEvent) => internal.handlePiEvent(event);
		await internal.session.prompt("/display-fixture");
		expect(managed.snapshot().state.items).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ title: "display_message", lines: ["MESSAGE:hello"] }),
				expect.objectContaining({ title: "display_entry", lines: ["ENTRY:saved"] }),
			]),
		);
		emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "display_tool", args: { value: "hello" } });
		expect(managed.snapshot().state.tools.t1?.extensionView?.call?.[0]).toContain("CALL:hello");
		expect(managed.snapshot().state.tools.t1?.extensionView?.call?.[0]).toContain("\x1b[");
		vi.useFakeTimers();
		for (let i = 0; i < 10; i++)
			emit({
				type: "tool_execution_update",
				toolCallId: "t1",
				toolName: "display_tool",
				args: { value: "hello" },
				partialResult: { content: [{ type: "text", text: String(i) }], details: {} },
			});
		expect(managed.snapshot().state.tools.t1?.extensionView?.result).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1);
		expect(managed.snapshot().state.tools.t1?.extensionView?.result?.[0]).toContain("RESULT:hello:9:true");
		const firstResult = resultSpy.mock.calls[0]![3];
		expect(firstResult.state).toBe(callSpy.mock.calls[0]![2].state);
		expect(firstResult).toMatchObject({
			args: { value: "hello" },
			toolCallId: "t1",
			expanded: true,
			argsComplete: true,
			isPartial: true,
			showImages: false,
			outputPad: 0,
		});
		for (let i = 0; i < 10; i++) firstResult.invalidate();
		await vi.advanceTimersByTimeAsync(199);
		expect(resultSpy).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(resultSpy).toHaveBeenCalledTimes(2);
		expect(resultSpy.mock.calls[1]![3].lastComponent).toBe(resultSpy.mock.results[0]!.value);
		expect(emitted.filter((e) => e.type === "tool_view" && e.view.result)).toHaveLength(1);

		emit({
			type: "tool_execution_end",
			toolCallId: "t1",
			toolName: "display_tool",
			result: { content: [{ type: "text", text: "done" }], details: {} },
			isError: false,
		});
		expect(managed.snapshot().state.tools.t1?.extensionView?.result?.[0]).toContain("RESULT:hello:done:false");
		await vi.advanceTimersByTimeAsync(500);
		vi.useRealTimers();
		for (const name of ["read", "bash", "broken_tool", "resolved_tool", "write"])
			emit({ type: "tool_execution_start", toolCallId: name, toolName: name, args: {} });
		expect(managed.snapshot().state.tools.read?.extensionView).toBeUndefined();
		expect(managed.snapshot().state.tools.bash?.extensionView).toBeUndefined();
		expect(managed.snapshot().state.tools.broken_tool?.extensionView).toBeUndefined();
		expect(managed.snapshot().state.tools.resolved_tool?.extensionView).toEqual({ call: ["RESOLVED"] });
		expect(managed.snapshot().state.tools.write?.extensionView).toEqual({ call: ["OVERRIDE"] });
		internal.session.sessionManager.appendMessage({
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "fixture",
			timestamp: 1,
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: "history", name: "display_tool", arguments: { value: "past" } }],
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		internal.session.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "history",
			toolName: "display_tool",
			content: [{ type: "text", text: "stored" }],
			details: {},
			isError: false,
			timestamp: 2,
		});
		internal.rebuildState();
		expect(managed.snapshot().state.tools.history?.extensionView?.result?.[0]).toContain("RESULT:past:stored:false");
		const callCount = callSpy.mock.calls.length;
		const resultCount = resultSpy.mock.calls.length;
		internal.rebuildState();
		expect(callSpy).toHaveBeenCalledTimes(callCount);
		expect(resultSpy).toHaveBeenCalledTimes(resultCount);
		await internal.reload();
		expect(managed.snapshot().state.tools.history?.extensionView?.result?.[0]).toContain("RESULT:past:stored:false");
		expect(managed.snapshot().state.items).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ title: "display_message", lines: ["MESSAGE:hello"] }),
				expect.objectContaining({ title: "display_entry", lines: ["ENTRY:saved"] }),
			]),
		);
	} finally {
		await registry.dispose();
		// Registry startup installs bundled search tools asynchronously.
		await registry.searchTools.start();
		await registry.searchTools.whenIdle();
		await rm(home, { recursive: true, force: true });
	}
}, 30_000);
