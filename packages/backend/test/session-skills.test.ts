import "../src/bootstrap.ts";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, getCurrentSystemMessage } from "@earendil-works/pi-ai";
import { type AgentSession, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ManagedSession, type ManagedSessionDeps } from "../src/managed-session.ts";
import type { SessionRegistry } from "../src/registry.ts";
import { createHandlers } from "../src/server.ts";
import { ArgonSettingsStore } from "../src/settings.ts";

let home: string;
let agentDir: string;
let trusted: boolean;
let deps: ManagedSessionDeps;
const sessions: ManagedSession[] = [];

beforeEach(async () => {
	home = await realpath(await mkdtemp(join(tmpdir(), "argon-session-skills-")));
	agentDir = join(home, "agent");
	await mkdir(agentDir);
	vi.stubEnv("HOME", home);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(agentDir, "sessions"));
	trusted = false;
	deps = {
		agentDir,
		settings: new ArgonSettingsStore(home),
		modelRuntime: await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: join(agentDir, "models.json"),
			refreshOnCreate: false,
		}),
		resolveProjectTrust: async () => ({ trusted, info: { status: trusted ? "trusted" : "untrusted" } }),
	};
});

afterEach(async () => {
	await Promise.all(sessions.splice(0).map((session) => session.dispose()));
	vi.unstubAllEnvs();
	await rm(home, { recursive: true, force: true });
});

async function load(sessionPath?: string) {
	const session = await ManagedSession.load(
		sessionPath ? { kind: "open", sessionPath } : { kind: "new", cwd: home },
		deps,
	);
	sessions.push(session);
	return session;
}

async function loadWithModel() {
	const faux = fauxProvider({ provider: "test-skills", api: "test-skills" });
	deps.modelRuntime.registerNativeProvider(faux.provider);
	const session = await load();
	session.rename("Test");
	const { provider, id } = faux.getModel();
	await session.setModel({ provider, id }, deps.modelRuntime);
	const pi = (session as unknown as { session: AgentSession }).session;
	return { session, pi, faux };
}

async function skill(root: string, name: string) {
	const dir = join(root, "skills", name);
	await mkdir(dir, { recursive: true });
	const path = join(dir, "SKILL.md");
	await writeFile(path, `---\nname: ${name}\ndescription: Use ${name} for testing\n---\n\nBody of ${name}\n`);
	return path;
}

function commands(session: ManagedSession) {
	return session
		.listCommands()
		.filter((c) => c.source === "skill")
		.map((c) => c.name);
}

it("toggles live, default-off and extension skills only for this session and restores them on reopen", async () => {
	const first = await skill(agentDir, "first");
	const second = await skill(agentDir, "second");
	const settings = join(agentDir, "settings.json");
	await writeFile(settings, JSON.stringify({ skills: ["-skills/second/SKILL.md"] }));
	const { session, pi, faux } = await loadWithModel();
	const before = session.snapshot();
	const builtin = before.state.skills!.find((s) => s.name === "argon-extension")!;
	expect(builtin.enabled).toBe(true);
	expect(before.state.skills).toContainEqual(expect.objectContaining({ path: second, enabled: false }));
	expect(commands(session)).toContain("skill:first");
	expect(commands(session)).not.toContain("skill:second");
	session.setSkillEnabled(first, false);
	session.setSkillEnabled(first, false);
	session.setSkillEnabled(second, true);
	session.setSkillEnabled(builtin.path, false);
	expect(session.eventsSince(before.seq)?.filter(({ event }) => event.type === "skills_changed")).toHaveLength(3);
	expect(before.state.skills).toContainEqual(expect.objectContaining({ path: first, enabled: true }));
	expect(commands(session)).not.toContain("skill:first");
	expect(commands(session)).not.toContain("skill:argon-extension");
	expect(commands(session)).toContain("skill:second");

	const requests: { skills?: string | null; user: string }[] = [];
	faux.setResponses([
		({ messages }) => {
			requests.push({
				skills: getCurrentSystemMessage(messages)?.sections?.skills,
				user: JSON.stringify(messages.findLast((m) => m.role === "user")),
			});
			return fauxAssistantMessage("Done");
		},
	]);
	await pi.prompt("/skill:second");
	expect(requests[0]?.skills).toContain(second);
	expect(requests[0]?.skills).not.toContain(first);
	expect(requests[0]?.skills).not.toContain(builtin.path);
	expect(requests[0]?.user).toContain("Body of second");
	const path = session.sessionPath!;
	await session.dispose();
	const reopened = await load(path);
	expect(reopened.snapshot().state.skills).toEqual(session.snapshot().state.skills);
	expect(commands(reopened)).toContain("skill:second");
	expect(commands(reopened)).not.toContain("skill:first");
	expect((await load()).snapshot().state.skills).toEqual(before.state.skills);
	expect(JSON.parse(await readFile(settings, "utf8")).skills).toEqual(["-skills/second/SKILL.md"]);
});

it("keeps an active run's prompt and tools intact and applies toggles to the next run", async () => {
	const path = await skill(agentDir, "in-flight");
	const { session, pi, faux } = await loadWithModel();
	const prompts: string[] = [];
	const requested = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>();
	faux.setResponses([
		async ({ messages }) => {
			prompts.push(getCurrentSystemMessage(messages)?.sections?.skills ?? "");
			requested.resolve();
			await reply.promise;
			return fauxAssistantMessage("One");
		},
		({ messages }) => {
			prompts.push(getCurrentSystemMessage(messages)?.sections?.skills ?? "");
			return fauxAssistantMessage("Two");
		},
	]);
	const turn = pi.prompt("One");
	await requested.promise;
	try {
		const tools = vi.spyOn(pi, "setActiveToolsByName");
		const entries = pi.sessionManager.getEntries().length;
		session.setSkillEnabled(path, false);
		expect(tools).not.toHaveBeenCalled();
		expect(pi.systemPrompt).toContain(path);
		// /skill expansion and completion keep matching the prompt this run was built from.
		expect(commands(session)).toContain("skill:in-flight");
		expect(pi.resourceLoader.getSkills().skills.map((s) => s.filePath)).toContain(path);
		expect(pi.sessionManager.getEntries()).toHaveLength(entries);
		expect(session.snapshot().state.skills).toContainEqual(
			expect.objectContaining({ path, enabled: false, pending: true }),
		);
		// Toggling back before the run ends leaves nothing pending.
		session.setSkillEnabled(path, true);
		expect(session.snapshot().state.skills?.find((s) => s.path === path)?.pending).toBeUndefined();
		session.setSkillEnabled(path, false);
	} finally {
		reply.resolve();
		await turn;
	}
	expect(pi.systemPrompt).not.toContain(path);
	expect(commands(session)).not.toContain("skill:in-flight");
	const settled = session.snapshot().state.skills?.find((s) => s.path === path);
	expect(settled).toMatchObject({ enabled: false });
	expect(settled?.pending).toBeUndefined();
	await pi.prompt("Two");
	expect(prompts[0]).toContain(path);
	expect(prompts[1]).not.toContain(path);
	session.setSkillEnabled(path, true);
	expect(pi.systemPrompt).toContain(path);
});

it("reloads external skill changes only in the requested session, deferring during a run", async () => {
	const disabled = await skill(agentDir, "disabled");
	const other = await load();
	const { session, pi, faux } = await loadWithModel();
	const registry = { require: (id: string) => sessions.find((s) => s.sessionId === id) } as SessionRegistry;
	const handler = createHandlers(registry, {} as never, {} as never)["sessions.reloadResources"];
	const reload = () => handler({ sessionId: session.sessionId }, {} as never);
	session.setSkillEnabled(disabled, false);
	const before = session.snapshot();
	const added = await skill(agentDir, "added");
	expect(commands(session)).not.toContain("skill:added");
	expect(await reload()).toEqual({ pending: false });
	expect(session.eventsSince(before.seq)?.some(({ event }) => event.type === "skills_changed")).toBe(true);
	expect(commands(session)).toContain("skill:added");
	expect(commands(session)).not.toContain("skill:disabled");
	expect(pi.systemPrompt).toContain(added);
	expect(commands(other)).not.toContain("skill:added");

	const requested = Promise.withResolvers<void>();
	const reply = Promise.withResolvers<void>();
	faux.setResponses([
		async () => {
			requested.resolve();
			await reply.promise;
			return fauxAssistantMessage("Done");
		},
	]);
	const turn = pi.prompt("One");
	await requested.promise;
	try {
		await rm(added);
		expect(await reload()).toEqual({ pending: true });
		expect(commands(session)).toContain("skill:added");
	} finally {
		reply.resolve();
		await turn;
	}
	await vi.waitFor(() => expect(session.configRefreshPending).toBe(false));
	expect(commands(session)).not.toContain("skill:added");
	expect(pi.systemPrompt).not.toContain(added);
	expect(session.snapshot().state.items).toContainEqual(expect.objectContaining({ kind: "user", text: "One" }));
});

it("only offers project skills under trust and revalidates overrides on reload", async () => {
	const project = join(home, ".argon");
	const path = await skill(project, "private-skill");
	await writeFile(join(project, "settings.json"), JSON.stringify({ skills: ["-skills/private-skill/SKILL.md"] }));
	const session = await load();
	const current = () => session.snapshot().state.skills?.find((s) => s.path === path);
	expect(current()).toBeUndefined();
	expect(() => session.setSkillEnabled(path, true)).toThrow(/not available/);
	trusted = true;
	await session.refreshProjectTrust();
	expect(current()?.enabled).toBe(false);
	session.setSkillEnabled(path, true);
	expect(commands(session)).toContain("skill:private-skill");
	trusted = false;
	await session.refreshProjectTrust();
	expect(current()).toBeUndefined();
	expect(commands(session)).not.toContain("skill:private-skill");
	expect(() => session.setSkillEnabled(path, true)).toThrow(/not available/);
});
