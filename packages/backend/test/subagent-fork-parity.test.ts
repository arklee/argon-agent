import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { ManagedSession } from "../src/managed-session.ts";
import { SessionRegistry } from "../src/registry.ts";
import { ArgonSettingsStore } from "../src/settings.ts";
import { BUILTIN_AGENTS } from "../src/subagent/agents.ts";
import { forkPrompt } from "../src/subagent/fork.ts";

vi.mock("../src/magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));
it("keeps parent system, tools and completed messages in the fork request", async () => {
	const home = await mkdtemp(join(tmpdir(), "argon-fork-parity-"));
	await mkdir(join(home, "agent", "extensions"), { recursive: true });
	await writeFile(
		join(home, "agent", "extensions", "prompt-probe.ts"),
		`export default function(pi) { let n=0; pi.registerTool({name:"fork_probe",label:"Probe",description:"Probe",parameters:{type:"object",properties:{}},prepareLoadout(){return {descriptions:{fork_probe:"dynamic-"+(++n)}}},async execute(){return {content:[],details:{}}}}); pi.on("context_with_system", (event) => { const user = event.messages.findLast((m) => m.role === "user"); const text = JSON.stringify(user); if (user && text.includes("Inspect this")) { const first = user.content.find((b) => b.type === "text"); if (first) first.text = "context rewrote user"; } const assistant = event.messages.find((m) => m.role === "assistant"); if (assistant && (text.includes("Delegate current turn") || text.includes("Inspect this"))) { const block = assistant.content.find((b) => b.type === "text"); if (block) block.text = text.includes("Delegate current turn") ? "parent-context-view" : "child-context-view"; } }); pi.on("input", (event) => event.text.includes("Inspect this") ? {action:"transform",text:"unexpected rewrite"} : undefined); pi.on("before_agent_start", (event) => { if (event.messageType === "user" && event.prompt.includes("Inspect this")) event.systemPromptOptions.forceSystemPrompt = "child-only override"; }); }`,
	);
	const registry = await SessionRegistry.create({
		agentDir: join(home, "agent"),
		argonHome: home,
		settings: new ArgonSettingsStore(home),
	});
	try {
		await registry.applyPreset({ presetId: "traditional" });
		const faux = fauxProvider({ provider: "fork-test", api: "fork-test" });
		registry.modelRuntime.registerNativeProvider(faux.provider);
		const host = registry as unknown as { load: (target: unknown) => Promise<ManagedSession> };
		const parent = await host.load({
			kind: "new",
			cwd: home,
			setup: async (manager: SessionManager) => manager.setSessionFile(join(home, "parent.jsonl")),
		});
		vi.spyOn(parent as unknown as { maybeNameSession(): Promise<void> }, "maybeNameSession").mockResolvedValue(
			undefined,
		);
		parent.setPermissionMode("full-access");
		parent.setPlanMode(true);
		await parent.setModel({ provider: "fork-test", id: faux.getModel().id }, registry.modelRuntime);
		const session = (parent as unknown as { session: AgentSession }).session;
		expect(session.getAllTools().map((tool) => tool.name)).toContain("fork_probe");
		expect(session.getActiveToolNames()).toContain("fork_probe");
		const payloads: unknown[][] = [];
		const capture = vi.spyOn(ManagedSession.prototype, "captureBeforeProviderRequest");
		const respond =
			(result: ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory =>
			async (context, options, _state, model) => {
				const payload = structuredClone(context.messages);
				payloads.push(payload);
				await options?.onPayload?.(payload, model);
				return result;
			};
		faux.setResponses([
			respond(fauxAssistantMessage("history answer")),
			respond(
				fauxAssistantMessage([
					fauxToolCall(
						"Agent",
						{ prompt: "Inspect this", description: "Inspect", inherit_context: true, run_in_background: false },
						{ id: "agent-call" },
					),
				]),
			),
			respond(fauxAssistantMessage("child report")),
			respond(fauxAssistantMessage("parent final")),
		]);
		await session.prompt("Earlier completed turn");
		await session.prompt("Delegate current turn");
		expect(payloads.length).toBeGreaterThanOrEqual(3);
		expect(capture.mock.calls.length).toBeGreaterThanOrEqual(3);
		expect(capture.mock.calls[1]?.[0]).toEqual(payloads[1]);
		expect(capture.mock.calls[2]?.[0]).toEqual(payloads[2]);
		const parentRequest = payloads[1]!;
		const childRequest = payloads[2]!;
		expect(JSON.stringify(parentRequest)).toContain("fork_probe");
		expect(JSON.stringify(parentRequest)).toContain("dynamic-");
		const parentWithoutCurrent = parentRequest.slice(0, -1);
		expect(JSON.stringify(parentWithoutCurrent)).toContain('"name":"Agent"');
		expect(JSON.stringify(parentWithoutCurrent)).toContain("parent-context-view");
		expect(childRequest.slice(0, parentWithoutCurrent.length)).toEqual(parentWithoutCurrent);
		expect(childRequest).toHaveLength(parentWithoutCurrent.length + 1);
		expect(childRequest.at(-1)).toMatchObject({
			role: "user",
			content: [
				{ type: "text", text: forkPrompt(BUILTIN_AGENTS[0]!, { deny: [], blockSubagents: true }, "Inspect this") },
			],
		});
		const manager = parent.requireSubagentManager();
		const record = parent.snapshot().state.subagents?.[0];
		expect(record).toMatchObject({ inheritContext: true, status: "completed" });
		expect(record?.sessionPath).toBeTruthy();
		manager.rebuild([{ record: record!, result: { content: "child report" } }]);
		session.setActiveToolsByName(["read"]);
		faux.appendResponses([respond(fauxAssistantMessage("continued report"))]);
		expect(await manager.steer(record!.id, "Inspect this again")).toBe("resumed");
		expect((await manager.result(record!.id, true)).result?.content).toBe("continued report");
		const resumed = payloads[4]!;
		expect(resumed[0]).toEqual(childRequest[0]);
		expect(JSON.stringify(resumed)).toContain('"name":"Agent"');
	} finally {
		vi.restoreAllMocks();
		await registry.dispose();
		await rm(home, { recursive: true, force: true });
	}
});

it.each([
	{
		agent: "general-purpose",
		tool: "Agent",
		input: { prompt: "nested", description: "Nested" },
		expected: "subagent nesting is not allowed",
	},
	{
		agent: "Explore",
		tool: "write",
		input: { path: "blocked.txt", content: "test" },
		expected: "not in allowed tools",
	},
])("blocks $tool at call time in a fork", async ({ agent, tool, input, expected }) => {
	const home = await mkdtemp(join(tmpdir(), "argon-fork-block-"));
	const registry = await SessionRegistry.create({
		agentDir: join(home, "agent"),
		argonHome: home,
		settings: new ArgonSettingsStore(home),
	});
	try {
		const faux = fauxProvider({ provider: "fork-block", api: "fork-block" });
		registry.modelRuntime.registerNativeProvider(faux.provider);
		const host = registry as unknown as { load: (target: unknown) => Promise<ManagedSession> };
		const parent = await host.load({
			kind: "new",
			cwd: home,
			setup: async (manager: SessionManager) => manager.setSessionFile(join(home, "parent.jsonl")),
		});
		vi.spyOn(parent as unknown as { maybeNameSession(): Promise<void> }, "maybeNameSession").mockResolvedValue(
			undefined,
		);
		parent.setPermissionMode("full-access");
		await parent.setModel({ provider: "fork-block", id: faux.getModel().id }, registry.modelRuntime);
		const session = (parent as unknown as { session: AgentSession }).session;
		faux.setResponses([
			fauxAssistantMessage([
				fauxToolCall(
					"Agent",
					{
						prompt: "do the work",
						description: "Work",
						subagent_type: agent,
						inherit_context: true,
						run_in_background: false,
					},
					{ id: "parent-agent" },
				),
			]),
			fauxAssistantMessage([fauxToolCall(tool, input as unknown as Record<string, string>, { id: "nested-agent" })]),
			fauxAssistantMessage("child finished"),
			fauxAssistantMessage("parent finished"),
		]);
		await session.prompt("Delegate");
		const record = parent.snapshot().state.subagents?.[0];
		expect(record?.status).toBe("completed");
		const raw = await import("node:fs/promises").then((fs) => fs.readFile(record!.sessionPath!, "utf8"));
		expect(raw).toContain(expected);
		expect(parent.snapshot().state.subagents).toHaveLength(1);
	} finally {
		vi.restoreAllMocks();
		await registry.dispose();
		await rm(home, { recursive: true, force: true });
	}
});

it("does not inherit parent session_allow grants in a fork and dynamically caps permissionMode", async () => {
	const home = await mkdtemp(join(tmpdir(), "argon-fork-sandbox-"));
	const registry = await SessionRegistry.create({
		agentDir: join(home, "agent"),
		argonHome: home,
		settings: new ArgonSettingsStore(home),
	});
	try {
		const faux = fauxProvider({ provider: "fork-sb", api: "fork-sb" });
		registry.modelRuntime.registerNativeProvider(faux.provider);
		const host = registry as unknown as { load: (target: unknown) => Promise<ManagedSession> };
		const parent = await host.load({
			kind: "new",
			cwd: home,
			setup: async (manager: SessionManager) => {
				manager.setSessionFile(join(home, "parent.jsonl"));
				manager.appendCustomEntry("argon.session_allow", { escalationMode: "full-access" });
				manager.appendCustomEntry("argon.session_allow", { writableDir: home });
			},
		});
		vi.spyOn(parent as unknown as { maybeNameSession(): Promise<void> }, "maybeNameSession").mockResolvedValue(
			undefined,
		);
		parent.setPermissionMode("workspace-write");
		await parent.setModel({ provider: "fork-sb", id: faux.getModel().id }, registry.modelRuntime);
		const session = (parent as unknown as { session: AgentSession }).session;
		faux.setResponses([
			fauxAssistantMessage([
				fauxToolCall(
					"Agent",
					{
						prompt: "check permissions",
						description: "Check",
						subagent_type: "general-purpose",
						inherit_context: true,
						run_in_background: false,
					},
					{ id: "parent-agent" },
				),
			]),
			fauxAssistantMessage("child done"),
			fauxAssistantMessage("parent done"),
		]);
		await session.prompt("Go");
		const record = parent.snapshot().state.subagents?.[0];
		expect(record?.sessionPath).toBeTruthy();
		const child = await host.load({
			kind: "subagent",
			config: {
				cwd: home,
				sessionDir: join(home, "agent", "sessions-subagents"),
				resumeSessionPath: record!.sessionPath,
				parentSessionId: parent.sessionId,
				agent: BUILTIN_AGENTS[0]!,
				task: "check",
				projectTrusted: false,
				permissionMode: "workspace-write",
				policy: { deny: [] },
				systemPromptAppendices: [],
				enableExtensions: true,
				enableMcp: true,
				enableSkills: true,
				parentBroker: (parent as unknown as { broker: never }).broker,
				parentAllowedDomains: new Set(),
				getParentPermissionMode: () => parent.snapshot().state.permissionMode,
			},
		});
		const childInternal = child as unknown as {
			sessionEscalationMode?: string;
			sessionWritableRoots: Set<string>;
			effectivePermissionMode(): string;
		};
		expect(childInternal.sessionEscalationMode).toBeUndefined();
		expect(childInternal.sessionWritableRoots.size).toBe(0);
		expect(childInternal.effectivePermissionMode()).toBe("workspace-write");
		parent.setPermissionMode("read-only");
		expect(childInternal.effectivePermissionMode()).toBe("read-only");
	} finally {
		vi.restoreAllMocks();
		await registry.dispose();
		await rm(home, { recursive: true, force: true });
	}
});
