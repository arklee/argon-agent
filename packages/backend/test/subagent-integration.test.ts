import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import type { InteractionBroker } from "../src/interactions.ts";
import type { ManagedSession, SessionTarget } from "../src/managed-session.ts";
import { SessionRegistry } from "../src/registry.ts";
import { ArgonSettingsStore } from "../src/settings.ts";
import { discoverAgents, effectiveSubagentSettings, findAgent } from "../src/subagent/agents.ts";

it("keeps background run settings when subagent customization is disabled", () => {
	expect(
		effectiveSubagentSettings({
			customize: false,
			maxConcurrent: 3,
			inheritContext: "always",
			enableMcp: false,
			disabled: ["Explore"],
		}),
	).toEqual({
		customize: false,
		maxConcurrent: 3,
		inheritContext: "always",
		enableExtensions: true,
		enableMcp: true,
		enableSkills: true,
	});
});
vi.mock("../src/magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));

it("exposes role bash tools in codemode-only and prevents nested delegation", async () => {
	const home = await mkdtemp(join(tmpdir(), "argon-subagent-"));
	const agentDir = join(home, "agent");
	const settings = new ArgonSettingsStore(home, undefined, { supported: true, mechanism: "seatbelt" });
	const registry = await SessionRegistry.create({ agentDir, argonHome: home, settings });
	await registry.applyPreset({ presetId: "codex", overrides: { mode: "codemode_only" } });
	await registry.searchTools.start();
	const host = registry as unknown as {
		load(target: SessionTarget): Promise<ManagedSession>;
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
			identity: { id: "abc123", handle: "explore" },
			agent: findAgent(agents, "Explore"),
			task: "Inspect the repository",
			projectTrusted: false,
			permissionMode: "workspace-write" as const,
			policy: { deny: [] },
			systemPromptAppendices: [],
			enableExtensions: true,
			enableMcp: false,
			enableSkills: false,
			parentBroker: rootBroker,
			parentAllowedDomains: domains,
		};
		const explorer = await host.load({ kind: "subagent", config });
		expect(explorer.snapshot().state.subagent).toMatchObject({ id: "abc123", handle: "explore" });
		const explorerSession = (explorer as unknown as { session: AgentSession }).session;
		expect(explorerSession.getActiveToolNames()).toEqual(
			expect.arrayContaining(["read", "bash", "grep", "find", "ls", "codemode"]),
		);
		expect(explorerSession.getActiveToolNames()).not.toContain("exec_command");
		expect(explorerSession.getActiveToolNames()).not.toContain("write_stdin");
		expect(explorerSession.getActiveToolNames()).not.toContain("write");
		expect(explorerSession.getActiveToolNames()).not.toContain("edit");

		const child = await host.load({
			kind: "subagent",
			config: { ...config, agent: findAgent(agents, "general-purpose") },
		});
		const session = (child as unknown as { session: AgentSession }).session;
		const request = (child as unknown as { checkToolCall(check: unknown): Promise<unknown> }).checkToolCall({
			toolCallId: "approval",
			toolName: "external_tool",
			input: {},
			signal: undefined,
		});
		await vi.waitFor(() => expect(parent.snapshot().state.pendingInteractions).toHaveLength(1));
		const interaction = parent.snapshot().state.pendingInteractions[0]!;
		expect(interaction).toMatchObject({ kind: "tool_approval", subagent: { id: "abc123", handle: "explore" } });
		rootBroker.respond(interaction.id, { decision: "deny" });
		await request;
		const toolNames = session.getAllTools().map((t) => t.name);
		for (const name of ["Agent", "get_subagent_result", "steer_subagent", "stop_subagent", "subagent"]) {
			expect(toolNames).not.toContain(name);
		}
	} finally {
		vi.restoreAllMocks();
		await registry.dispose();
		await rm(home, { recursive: true, force: true });
	}
});
