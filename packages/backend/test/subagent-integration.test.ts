import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import type { InteractionBroker } from "../src/interactions.ts";
import type { ExtensionSessionHost, ManagedSession, SessionTarget } from "../src/managed-session.ts";
import { SessionRegistry } from "../src/registry.ts";
import { ArgonSettingsStore } from "../src/settings.ts";
import { discoverAgents, findAgent } from "../src/subagent/agents.ts";
import type { ChildSessionHandle } from "../src/subagent/runner.ts";

vi.mock("../src/magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));

it("exposes role bash tools in codemode-only and permits nested delegation using the root approval broker", async () => {
	const home = await mkdtemp(join(tmpdir(), "argon-subagent-"));
	const agentDir = join(home, "agent");
	const settings = new ArgonSettingsStore(home, undefined, { supported: true, mechanism: "seatbelt" });
	vi.spyOn(settings, "get").mockReturnValue({ ...settings.get(), defaultToolPreset: "codemode_only" });
	const registry = await SessionRegistry.create({ agentDir, argonHome: home, settings });
	await registry.searchTools.start();
	const host = registry as unknown as {
		load(target: SessionTarget): Promise<ManagedSession>;
		sessionHost: ExtensionSessionHost;
	};
	try {
		const parent = await registry.create(home);
		const rootBroker = (parent as unknown as { broker: InteractionBroker }).broker;
		const domains = new Set(["example.com"]);
		const agents = await discoverAgents(home, { agentDir, projectTrusted: false });
		const config = {
			cwd: home,
			sessionDir: join(agentDir, "sessions-subagents"),
			parentSessionId: parent.sessionId,
			agent: findAgent(agents, "Explore"),
			task: "Inspect the repository",
			projectTrusted: false,
			permissionMode: "ask" as const,
			policy: { deny: [] },
			systemPromptAppendices: [],
			enableExtensions: true,
			enableMcp: false,
			enableSkills: false,
			parentBroker: rootBroker,
			parentAllowedDomains: domains,
		};
		const explorer = await host.load({ kind: "subagent", config });
		const explorerSession = (explorer as unknown as { session: AgentSession }).session;
		expect(explorerSession.getActiveToolNames()).toEqual(
			expect.arrayContaining(["read", "bash", "grep", "find", "ls", "codemode"]),
		);
		expect(explorerSession.getActiveToolNames()).not.toContain("write");
		expect(explorerSession.getActiveToolNames()).not.toContain("edit");

		const child = await host.load({
			kind: "subagent",
			config: { ...config, agent: findAgent(agents, "general-purpose"), parentToolPreset: "codemode_only" },
		});
		const session = (child as unknown as { session: AgentSession }).session;
		expect(session.getAllTools().map((t) => t.name)).toContain("subagent");
		const spawn = vi.spyOn(host.sessionHost, "spawnSubagent").mockResolvedValue({
			sessionId: "nested-test",
			sessionPath: undefined,
			modelLabel: undefined,
			thinkingLevel: "off",
			setSessionName() {},
			runPrompt: async () => ({ content: "Done", tokens: 0, branch: [] }),
			abort: async () => {},
		} satisfies ChildSessionHandle);
		const tool = session.extensionRunner.getToolDefinition("subagent")!;
		await tool.execute("nested-call", { task: "A nested task" }, undefined, undefined, {
			cwd: home,
			sessionManager: session.sessionManager,
			isProjectTrusted: () => false,
		} as unknown as ExtensionToolContext);
		expect(spawn).toHaveBeenCalledWith(
			expect.objectContaining({
				parentSessionId: child.sessionId,
				parentBroker: rootBroker,
				parentAllowedDomains: domains,
				parentToolPreset: "codemode_only",
				permissionMode: "ask",
			}),
		);
	} finally {
		vi.restoreAllMocks();
		await registry.dispose();
		await rm(home, { recursive: true, force: true });
	}
});
