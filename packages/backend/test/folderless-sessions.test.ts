import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type SessionInfo, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionRegistry } from "../src/registry.ts";
import { ArgonSettingsStore } from "../src/settings.ts";

vi.mock("../src/magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));

let home: string;
let registry: SessionRegistry;

beforeEach(async () => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "argon-folderless-sessions-")));
	vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(home, "sessions"));
	// Keep session files in the test directory (pi's default is the user's own session directory).
	const create = SessionManager.create.bind(SessionManager);
	vi.spyOn(SessionManager, "create").mockImplementation((cwd) => create(cwd, join(home, "sessions")));
	mkdirSync(join(home, "Documents"));
	mkdirSync(join(home, "sessions"));
	registry = await SessionRegistry.create({
		agentDir: join(home, "agent"),
		argonHome: home,
		documentsDir: join(home, "Documents"),
		settings: new ArgonSettingsStore(home),
	});
});

afterEach(async () => {
	await registry.dispose();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(home, { recursive: true, force: true });
});

/** Pretend the sessions were saved: their files exist and pi lists them (while the files exist). */
function listAsSaved(sessions: { sessionPath?: string; sessionId: string }[], cwd: string) {
	const index = (registry as unknown as { sessionIndex: { list(): Promise<SessionInfo[]> } }).sessionIndex;
	for (const session of sessions) writeFileSync(session.sessionPath!, "");
	vi.spyOn(index, "list").mockImplementation(async () =>
		sessions
			.filter((session) => existsSync(session.sessionPath!))
			.map(
				(session) =>
					({
						path: session.sessionPath!,
						id: session.sessionId,
						cwd,
						created: new Date(),
						modified: new Date(),
						messageCount: 1,
						firstMessage: "hi",
						allMessagesText: "hi",
					}) as SessionInfo,
			),
	);
}

it("removes a blank folderless session's empty directory when it unloads", async () => {
	const session = await registry.createFolderless();
	const dir = session.snapshot().state.cwd;
	expect(dir.startsWith(join(home, "Documents", "Argon"))).toBe(true);
	expect(session.snapshot().state.folderless).toBe(true);
	await registry.unload(session.sessionId, true);
	expect(existsSync(dir)).toBe(false);
});

it("deletes the directory with the last session that uses it", async () => {
	const first = await registry.createFolderless();
	const dir = first.snapshot().state.cwd;
	// A clone or fork works in the same directory.
	const second = await registry.create(dir);
	writeFileSync(join(dir, "page.html"), "<p>hi</p>");
	listAsSaved([first, second], dir);
	expect((await registry.list()).every((summary) => summary.folderless)).toBe(true);

	expect(await registry.folderlessInfo(first.sessionPath!)).toMatchObject({ dir, files: 1, sharedWith: 1 });
	await registry.delete(first.sessionPath!);
	expect(existsSync(join(dir, "page.html"))).toBe(true);

	expect(await registry.folderlessInfo(second.sessionPath!)).toMatchObject({ sharedWith: 0 });
	await registry.delete(second.sessionPath!);
	expect(existsSync(dir)).toBe(false);
});

it("leaves project directories alone when their sessions are deleted", async () => {
	const project = join(home, "project");
	mkdirSync(project);
	const session = await registry.create(project);
	listAsSaved([session], project);
	expect((await registry.list())[0]?.folderless).toBeUndefined();
	await registry.delete(session.sessionPath!);
	expect(existsSync(project)).toBe(true);
});

it("deletes a non-empty directory when explicitly deleting an unsaved folderless session", async () => {
	const session = await registry.createFolderless();
	const dir = session.snapshot().state.cwd;
	writeFileSync(join(dir, "draft.txt"), "hi");
	expect(existsSync(session.sessionPath!)).toBe(false);

	await registry.delete(session.sessionPath!);
	expect(existsSync(dir)).toBe(false);
});

it("ignores legacy scratch in projects.json and still removes it when its last session is deleted", async () => {
	await registry.dispose();
	const scratch = join(home, "scratch");
	mkdirSync(scratch);
	writeFileSync(join(scratch, "old.txt"), "x");
	writeFileSync(
		join(home, "projects.json"),
		JSON.stringify({ projects: [{ cwd: scratch, addedAt: 1, pinned: true }] }),
	);

	registry = await SessionRegistry.create({
		agentDir: join(home, "agent"),
		argonHome: home,
		documentsDir: join(home, "Documents"),
		settings: new ArgonSettingsStore(home),
	});
	expect(await registry.listProjects()).toEqual([]);

	const session = await registry.create(scratch);
	listAsSaved([session], scratch);
	await registry.delete(session.sessionPath!);
	expect(existsSync(scratch)).toBe(false);
});
