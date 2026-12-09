import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubagentRecord } from "@argon/shared";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { SessionRegistry } from "../src/registry.ts";
import { ArgonSettingsStore } from "../src/settings.ts";

vi.mock("../src/magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));
it("persists a blank parent, reopens its last branch state and rebuilds when navigating", async () => {
	const home = mkdtempSync(join(tmpdir(), "argon-subagent-persist-"));
	vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(home, "sessions"));
	const registry = await SessionRegistry.create({
		agentDir: join(home, "agent"),
		argonHome: home,
		settings: new ArgonSettingsStore(home),
	});
	try {
		const parent = await registry.create(home);
		const session = (parent as unknown as { session: AgentSession }).session;
		const initialId = parent.sessionId;
		const path = join(home, "parent.jsonl");
		session.sessionManager.setSessionFile(path);
		const record: SubagentRecord = {
			id: "abc123",
			handle: "explore",
			agent: "Explore",
			description: "Inspect",
			prompt: "Inspect",
			origin: "mention",
			mode: "background",
			status: "running",
			round: 1,
			inheritContext: false,
			createdAt: 1,
			sessionPath: join(home, "child.jsonl"),
		};
		const internal = parent as unknown as {
			persistSubagent: (record: SubagentRecord, result?: unknown) => void;
			rebuildState: () => void;
		};
		internal.persistSubagent(record);
		expect(existsSync(path)).toBe(true);
		expect(readFileSync(path, "utf8")).toContain("argon.subagent");
		const first = session.sessionManager.getLeafId()!;
		internal.persistSubagent(
			{ ...record, status: "completed", delivery: "held", endedAt: 3 },
			{ content: "persisted full report" },
		);
		const second = session.sessionManager.getLeafId()!;
		internal.rebuildState();
		expect(parent.snapshot().state.subagents?.[0]).toMatchObject({ status: "completed", delivery: "held" });
		expect((await parent.requireSubagentManager().result("abc123")).result?.content).toBe("persisted full report");
		session.sessionManager.branch(first);
		internal.rebuildState();
		const queued = (session as unknown as { _pendingNextTurnMessages: unknown[] })._pendingNextTurnMessages;
		expect(queued).toHaveLength(0);
		expect(parent.snapshot().state.subagents?.[0]?.status).toBe("interrupted");
		session.sessionManager.branch(second);
		internal.rebuildState();
		expect(queued).toHaveLength(1);
		expect(parent.snapshot().state.subagents?.[0]).toMatchObject({ status: "completed", delivery: "held" });
		await registry.unload(initialId, true);
		const reopened = await registry.open(path);
		expect(reopened.snapshot().state.subagents?.[0]).toMatchObject({ status: "completed", delivery: "held" });
		expect((await reopened.requireSubagentManager().result("abc123")).result?.content).toBe("persisted full report");
	} finally {
		await registry.dispose();
		rmSync(home, { recursive: true, force: true });
		vi.unstubAllEnvs();
	}
});

it("retains an active parent and stops its children when the parent is deleted", async () => {
	const home = mkdtempSync(join(tmpdir(), "argon-parent-lifecycle-"));
	const registry = await SessionRegistry.create({
		agentDir: join(home, "agent"),
		argonHome: home,
		settings: new ArgonSettingsStore(home),
	});
	try {
		const path = join(home, "parent.jsonl");
		const host = registry as unknown as {
			load: (target: unknown) => Promise<import("../src/managed-session.ts").ManagedSession>;
			sessionHost: { spawnSubagent: (options: unknown) => Promise<unknown> };
			sessionIndex: { list: () => Promise<unknown[]> };
		};
		const parent = await host.load({
			kind: "new",
			cwd: home,
			setup: async (manager: import("@earendil-works/pi-coding-agent").SessionManager) => manager.setSessionFile(path),
		});
		let finish!: (value: { content: string; tokens: number; branch: []; stopReason: string }) => void;
		const abort = vi.fn(async () => finish({ content: "stopped", tokens: 0, branch: [], stopReason: "aborted" }));
		vi.spyOn(host.sessionHost, "spawnSubagent").mockResolvedValue({
			sessionId: "child",
			sessionPath: undefined,
			modelLabel: undefined,
			thinkingLevel: "off",
			setSessionName: () => {},
			steer: async () => {},
			abort,
			runPrompt: () =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		});
		const { BUILTIN_AGENTS } = await import("../src/subagent/agents.ts");
		const run = parent.requireSubagentManager().start({
			parentSessionId: parent.sessionId,
			parentBranch: [],
			agent: BUILTIN_AGENTS[0]!,
			task: "work",
			cwd: home,
			projectTrusted: false,
			description: "work",
			background: true,
		});
		await vi.waitFor(() => expect(parent.hasActiveSubagents).toBe(true));
		await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
		const { attributedBroker } = await import("../src/interactions.ts");
		const broker = (parent as unknown as { broker: import("../src/interactions.ts").InteractionBroker }).broker;
		const childBroker = attributedBroker(broker, { id: run.record.id, handle: run.record.handle });
		const approval = childBroker.request(
			{ kind: "tool_approval", toolCallId: "t", toolName: "write", args: {} },
			{ fallback: { decision: "deny" } },
		);
		expect(parent.requireSubagentManager().resolve(run.record.id)?.waitingApproval).toBe(true);
		const interaction = parent.snapshot().state.pendingInteractions[0]!;
		broker.respond(interaction.id, { decision: "deny" });
		await approval;
		expect(parent.requireSubagentManager().resolve(run.record.id)?.waitingApproval).toBe(false);
		expect(parent.isListedRunning).toBe(true);
		await registry.unload(parent.sessionId);
		expect(registry.require(parent.sessionId)).toBe(parent);
		vi.spyOn(host.sessionIndex, "list").mockResolvedValue([{ path, id: parent.sessionId }]);
		await registry.delete(path);
		expect(abort).toHaveBeenCalledOnce();
		expect((await run.settled).status).toBe("aborted");
		expect(existsSync(path)).toBe(false);
	} finally {
		await registry.dispose();
		rmSync(home, { recursive: true, force: true });
		vi.restoreAllMocks();
	}
});
