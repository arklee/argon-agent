import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySessionEvent, createEmptySessionState, type SessionEvent } from "@argon/shared";
import type { ModelRuntime, SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { SandboxPolicy } from "../sandbox-policy.ts";
import { ArgonSettingsStore } from "../settings.ts";
import { projectHistory, type SubagentMentionDetails, subagentMentionItems } from "../translate.ts";
import {
	BUILTIN_AGENTS,
	discoverAgents,
	effectiveSubagentSettings,
	exportBuiltinAgents,
	parseAgentMarkdown,
	serializeAgentMarkdown,
	toSubagentInfo,
} from "./agents.ts";
import { resolveMentionTarget } from "./mention.ts";
import { buildMemoryAppendix, findEarlierRun, resolveModelSpec, runSubagent } from "./runner.ts";

const dirs: string[] = [];
async function temp() {
	const dir = await mkdtemp(join(tmpdir(), "argon-subagent-features-"));
	dirs.push(dir);
	return dir;
}
afterEach(async () => {
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

it("discovers only shipped agents when customization is off, ignoring all other settings", async () => {
	const dir = await temp();
	await mkdir(join(dir, "agents"));
	await mkdir(join(dir, ".argon", "agents"), { recursive: true });
	await writeFile(join(dir, "agents", "user.md"), "---\nname: user\n---\nUser");
	await writeFile(join(dir, ".argon", "agents", "project.md"), "---\nname: project\n---\nProject");
	expect(await discoverAgents(dir, { agentDir: dir, projectTrusted: true, customize: false })).toEqual(BUILTIN_AGENTS);
	expect(
		(await discoverAgents(dir, { agentDir: dir, projectTrusted: true, customize: true })).map((a) => a.name),
	).toContain("project");
	expect(
		(await discoverAgents(dir, { agentDir: dir, projectTrusted: false, customize: true })).map((a) => a.name),
	).not.toContain("project");
	expect(
		effectiveSubagentSettings({
			customize: false,
			models: { Explore: { provider: "x", id: "x" } },
			disabled: ["Explore"],
			enableMcp: false,
		}),
	).toEqual({ customize: false, enableExtensions: true, enableMcp: true, enableSkills: true });
});

it.each([
	{},
	{ models: { Explore: { provider: "p", id: "m" } } },
	{ thinking: { Explore: "high" } },
	{ disabled: ["Plan"] },
	{ enableSkills: false },
])("migrates customization once from stored preferences: %j", async (subagents) => {
	const home = await temp();
	await writeFile(join(home, "settings.json"), JSON.stringify({ subagents }));
	const settings = new ArgonSettingsStore(home);
	await settings.load();
	expect(settings.get().subagents?.customize).toBe(Object.keys(subagents).length > 0);
	await mkdir(join(home, "agent", "agents"), { recursive: true });
	await writeFile(join(home, "agent", "agents", "later.md"), "irrelevant");
	await settings.load();
	expect(settings.get().subagents?.customize).toBe(Object.keys(subagents).length > 0);
});

it("migrates even an unparseable markdown file, and never overwrites a name or slug on export", async () => {
	const home = await temp();
	const agentDir = join(home, "agent");
	await mkdir(join(agentDir, "agents"), { recursive: true });
	const original = "---\nname: eXpLoRe\n---\nMy override";
	await writeFile(join(agentDir, "agents", "different-name.md"), original);
	await writeFile(join(agentDir, "agents", "plan.md"), "invalid markdown");
	const settings = new ArgonSettingsStore(home);
	await settings.load();
	expect(settings.get().subagents?.customize).toBe(true);
	await exportBuiltinAgents(agentDir);
	await exportBuiltinAgents(agentDir);
	expect(await readFile(join(agentDir, "agents", "different-name.md"), "utf8")).toBe(original);
	expect(await readFile(join(agentDir, "agents", "plan.md"), "utf8")).toBe("invalid markdown");
	await expect(readFile(join(agentDir, "agents", "explore.md"))).rejects.toThrow();
	expect(await readFile(join(agentDir, "agents", "general-purpose.md"), "utf8")).toContain("name: general-purpose");
});

it("parses and serializes appearance, memory and Claude tool names with warnings for invalid fields", () => {
	const parsed = parseAgentMarkdown(
		'---\nname: Audit\ndisplay_name: Security audit\ncolor: "#12aBcD"\nmemory: project\nenabled: false\ntools: [Read, Glob, LS, Bash]\ndisallowed_tools: [Write, Edit]\ndisallowedTools: [Grep]\n---\nAudit code.',
	)!;
	expect(parsed).toMatchObject({
		displayName: "Security audit",
		color: "#12aBcD",
		memory: "project",
		enabled: false,
		tools: ["read", "find", "ls", "bash"],
		deny: ["write", "edit", "grep"],
	});
	expect(parsed.enabled).toBe(false);
	expect(parseAgentMarkdown(serializeAgentMarkdown(parsed))).toMatchObject({
		displayName: parsed.displayName,
		color: parsed.color,
		memory: parsed.memory,
		enabled: false,
	});
	const invalid = parseAgentMarkdown("---\nname: bad\ncolor: rainbow\nmemory: global\n---\n")!;
	expect(invalid.color).toBeUndefined();
	expect(invalid.memory).toBeUndefined();
	expect(invalid.warnings).toHaveLength(2);
	for (const builtin of BUILTIN_AGENTS) {
		const copy = parseAgentMarkdown(serializeAgentMarkdown(builtin))!;
		expect(toSubagentInfo(copy).modified).toBeUndefined();
		expect(toSubagentInfo({ ...copy, color: "blue" }).modified).toBe(true);
	}
});

it("injects only 200 memory lines, grants only the child's memory root and respects trust/read-only tools", async () => {
	const dir = await temp();
	const agent = { ...BUILTIN_AGENTS[0]!, memory: "user" as const };
	const memoryDir = join(dir, "agent-memory", "general-purpose");
	await mkdir(memoryDir, { recursive: true });
	await writeFile(join(memoryDir, "MEMORY.md"), Array.from({ length: 202 }, (_, i) => `line ${i + 1}`).join("\n"));
	const memory = await buildMemoryAppendix(dir, dir, agent, false);
	expect(memory.appendix).toContain("line 200");
	expect(memory.appendix).not.toContain("line 201");
	expect(memory.writableRoots).toEqual([memoryDir]);
	const readonly = await buildMemoryAppendix(dir, dir, { ...agent, tools: ["read"] }, false);
	expect(readonly.appendix).toContain("read-only");
	expect(readonly.writableRoots).toBeUndefined();
	expect((await buildMemoryAppendix(dir, dir, { ...agent, memory: "project" }, false)).warning).toContain(
		"not trusted",
	);
	for (const scope of ["project", "local"] as const) {
		expect((await buildMemoryAppendix(dir, dir, { ...agent, memory: scope }, true)).writableRoots?.[0]).toBe(
			join(dir, ".argon", scope === "local" ? "agent-memory-local" : "agent-memory", "general-purpose"),
		);
	}
	const policy = new SandboxPolicy(dir, dir, undefined, undefined, [memoryDir]);
	expect(policy.canWrite(join(memoryDir, "topic.md"))).toBe(true);
	expect(policy.canRead(join(memoryDir, "MEMORY.md"))).toBe(true);
	expect(policy.canWrite(join(dir, "auth.json"))).toBe(false);
	expect(new SandboxPolicy(dir, dir).canWrite(join(memoryDir, "topic.md"))).toBe(false);
});

const run = {
	agent: "Explore",
	runName: "auth-audit",
	sessionId: "child",
	task: "audit",
	status: "done" as const,
	tokens: 2,
	durationMs: 3,
};
function earlierBranch(): SessionEntry[] {
	return [
		{ type: "message", message: { role: "toolResult", details: { mode: "single", results: [run] } } },
	] as unknown as SessionEntry[];
}
it("finds the latest named run in tool results and mentions and resolves mention targets", () => {
	const branch = earlierBranch();
	expect(findEarlierRun(branch, "auth-audit")).toEqual(run);
	expect(resolveMentionTarget(branch, BUILTIN_AGENTS, "auth-audit")).toMatchObject({
		agent: { name: "Explore" },
		resume: "child",
		name: "auth-audit",
	});
	expect(resolveMentionTarget(branch, BUILTIN_AGENTS, "child").resume).toBe("child");
	expect(resolveMentionTarget([], BUILTIN_AGENTS, "explore").agent.name).toBe("Explore");
	expect(() => resolveMentionTarget([], BUILTIN_AGENTS, "Explore", ["Explore"])).toThrow("Available agents:");
	expect(() => resolveMentionTarget([], BUILTIN_AGENTS, "missing")).toThrow("Available agents:");
	const mentions = [
		{
			type: "custom_message",
			customType: "argon.subagent_mention",
			details: { results: [{ ...run, sessionId: "new-child" }] },
		},
	] as unknown as SessionEntry[];
	expect(findEarlierRun([...branch, ...mentions], "auth-audit")?.sessionId).toBe("new-child");
	expect(findEarlierRun([], "auth-audit")).toBeUndefined();
});

it("matches model punctuation and dates and falls back to another provider, preferring exact ids", async () => {
	const models = [
		{ provider: "other", id: "claude-sonnet-4-5-20250514" },
		{ provider: "other", id: "claude-sonnet-4.5" },
	];
	const runtime = { getModel: () => undefined, getAvailable: async () => models } as unknown as ModelRuntime;
	expect(await resolveModelSpec(runtime, "missing/claude-sonnet-4.5", undefined)).toBe(models[1]);
	expect(await resolveModelSpec(runtime, { provider: "missing", id: "claude-sonnet-4-5-2025-05-14" }, undefined)).toBe(
		models[0],
	);
	expect(
		await resolveModelSpec(
			{ ...runtime, getAvailable: async () => [models[0]] } as unknown as ModelRuntime,
			"missing/claude-sonnet-4.5",
			undefined,
		),
	).toBe(models[0]);
});

it("runs with effective defaults while off and carries run appearance/name through progress", async () => {
	const dir = await temp();
	const spawn = vi.fn(async (_options: import("./runner.ts").SpawnChildSessionOptions) => ({
		sessionId: "child",
		sessionPath: undefined,
		modelLabel: undefined,
		thinkingLevel: "off",
		setSessionName: vi.fn(),
		runPrompt: async () => ({ content: "ok", tokens: 1, branch: [] }),
		abort: vi.fn(),
	}));
	const result = await runSubagent(
		{
			agentDir: dir,
			argonHome: dir,
			modelRuntime: {} as ModelRuntime,
			getSubagentSettings: () => ({
				customize: false,
				enableExtensions: false,
				enableMcp: false,
				models: { "general-purpose": { provider: "invalid", id: "invalid" } },
			}),
			getParentPermissionMode: () => "ask",
			spawnChildSession: spawn,
			releaseChildSession: vi.fn(),
		},
		{
			parentSessionId: "parent",
			parentBranch: [],
			agent: { ...BUILTIN_AGENTS[0]!, displayName: "Worker", color: "cyan" },
			task: "work",
			name: "my-run",
			cwd: dir,
			projectTrusted: false,
		},
	);
	expect(spawn.mock.calls[0]?.[0]).toMatchObject({ enableExtensions: true, enableMcp: true, enableSkills: true });
	expect(result).toMatchObject({ runName: "my-run", agentDisplayName: "Worker", agentColor: "cyan", status: "done" });
});

it("projects persisted mentions into exactly the same items and reducer tool state as live events", () => {
	const details: SubagentMentionDetails = {
		mode: "single",
		results: [run],
		mention: { id: "mention", target: "Explore", text: "audit", timestamp: 123 },
	};
	const entry = {
		type: "custom_message",
		id: "entry",
		timestamp: new Date(123).toISOString(),
		customType: "argon.subagent_mention",
		content: "User ran @Explore with: audit\n\nok",
		display: true,
		details,
	} as unknown as SessionEntry;
	const history = projectHistory([entry]);
	expect(history.items).toEqual(subagentMentionItems(details));
	expect(history.items).toHaveLength(2);
	let state = createEmptySessionState({ sessionId: "parent", cwd: "/repo" });
	const events: SessionEvent[] = [
		{ type: "run_started" },
		...history.items.map((item) => ({ type: "item_added" as const, item })),
		{ type: "tool_started", toolCallId: "mention", name: "subagent", args: {} },
		{ type: "tool_ended", ...history.toolResults[0]! },
		{ type: "run_settled", aborted: false },
	];
	for (const event of events) state = applySessionEvent(state, event);
	expect(state.status).toBe("idle");
	expect(state.tools.mention?.status).toBe("done");
	expect(state.tools.mention?.display).toMatchObject({ kind: "subagent", runs: [{ runName: "auth-audit" }] });
});

it("enforces the custom switch for save/delete and exports builtins when enabling", async () => {
	const home = await temp();
	const settings = new ArgonSettingsStore(home);
	await settings.load();
	const { SessionRegistry } = await import("../registry.ts");
	const registry = Object.create(SessionRegistry.prototype) as import("../registry.ts").SessionRegistry;
	Object.assign(registry, { options: { settings, agentDir: join(home, "agent") }, isProjectTrusted: () => true });
	const preset = { name: "custom", description: "Custom", systemPrompt: "Work" };
	await expect(registry.saveSubagent(preset)).rejects.toMatchObject({ code: "bad_request" });
	await expect(registry.deleteSubagent("Plan")).rejects.toMatchObject({ code: "bad_request" });
	const enabled = await registry.setSubagentCustomize(true);
	expect(enabled.customize).toBe(true);
	expect(enabled.agentsDir).toBe(join(home, "agent", "agents"));
	expect(enabled.agents.every((a) => !a.modified)).toBe(true);
	await registry.saveSubagent(preset);
	expect((await registry.subagentListing()).agents.map((a) => a.name)).toContain("custom");
	await registry.setSubagentCustomize(false);
	expect((await registry.subagentListing()).agents.map((a) => a.name)).not.toContain("custom");
	expect(await readFile(join(home, "agent", "agents", "custom.md"), "utf8")).toContain("Custom");
});

it("adds a narrowly quoted final Seatbelt memory grant after ancestor write denies", async () => {
	const { withMemoryWriteAccess } = await import("../sandbox.ts");
	const { execFileSync } = await import("node:child_process");
	const dir = await temp();
	const root = join(dir, "memory's $(never-execute)");
	await mkdir(root);
	const profile = '(version 1)\n(deny file-write* (subpath "/protected"))\n; apostrophe: \'\n';
	const quote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
	const wrapped = `env /usr/bin/sandbox-exec -p ${quote(profile)} /bin/sh -c ${quote("echo 'hello'")}`;
	const result = withMemoryWriteAccess(wrapped, [root]);
	// Decode using the actual shell, without executing the wrapped command.
	const decoded = execFileSync("/bin/sh", ["-c", `set -- ${result}; printf '%s' "$4"`], { encoding: "utf8" });
	expect(decoded.startsWith(profile)).toBe(true);
	expect(decoded).toContain("(allow file-write* (subpath ");
	expect(decoded).toContain("memory's $(never-execute)");
	expect(() => withMemoryWriteAccess("unexpected wrapper", [root])).toThrow("unrecognized sandbox wrapper");
	expect(withMemoryWriteAccess(wrapped, [])).toBe(wrapped);
});

it("ignores memory symlinks that would grant access outside the designated directory", async () => {
	const dir = await temp();
	await mkdir(join(dir, "agent-memory"));
	await mkdir(join(dir, "secrets"));
	await symlink(join(dir, "secrets"), join(dir, "agent-memory", "general-purpose"));
	const result = await buildMemoryAppendix(dir, dir, { ...BUILTIN_AGENTS[0]!, memory: "user" }, true);
	expect(result.warning).toContain("symlink");
	expect(result.writableRoots).toBeUndefined();
	expect(result.appendix).toBeUndefined();
});
