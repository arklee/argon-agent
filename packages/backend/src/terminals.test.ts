import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TerminalEvent } from "@argon/shared";
import { afterEach, expect, it, vi } from "vitest";
import { loadTerminalSpawn, TerminalManager, type TerminalSpawn } from "./terminals.ts";

class FakePty {
	process = "test-shell";
	data = (_data: string) => {};
	exit = (_event: { exitCode: number; signal?: number }) => {};
	error = (_error: unknown) => {};
	onData = (listener: typeof this.data) => {
		this.data = listener;
		return { dispose() {} };
	};
	onExit = (listener: typeof this.exit) => {
		this.exit = listener;
		return { dispose() {} };
	};
	on = (_event: "error", listener: typeof this.error) => {
		this.error = listener;
	};
	write = vi.fn();
	resize = vi.fn();
	kill = vi.fn();
}
const homes: string[] = [];
const managers: TerminalManager[] = [];
function setup(env: NodeJS.ProcessEnv = { SHELL: "/bin/sh" }) {
	vi.useFakeTimers();
	const home = mkdtempSync(join(tmpdir(), "argon-terminals-"));
	homes.push(home);
	const ptys: FakePty[] = [];
	const spawn = vi.fn<TerminalSpawn>(() => {
		const pty = new FakePty();
		ptys.push(pty);
		return pty;
	});
	const manager = new TerminalManager(home, spawn, env, "linux");
	managers.push(manager);
	return { home, manager, ptys, spawn };
}
afterEach(async () => {
	const disposing = managers.splice(0).map((m) => m.dispose());
	if (vi.isFakeTimers()) await vi.runAllTimersAsync();
	await Promise.all(disposing);
	vi.useRealTimers();
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

it("validates cwd, clamps dimensions, uses a login shell and strips backend secrets", () => {
	const { manager, home, spawn } = setup({
		SHELL: "/bin/sh",
		PATH: "/custom",
		ARGON_TOKEN: "secret",
		ARGON_OTHER_SECRET: "secret",
		ELECTRON_RUN_AS_NODE: "1",
	});
	expect(() => manager.create(join(home, "missing"), 80, 24)).toThrow(expect.objectContaining({ code: "bad_request" }));
	const info = manager.create(home, 1, 999);
	expect(info).toMatchObject({ title: "test-shell", cols: 2, rows: 500 });
	expect(spawn).toHaveBeenCalledWith(
		"/bin/sh",
		["-l"],
		expect.objectContaining({
			env: { SHELL: "/bin/sh", PATH: "/custom", TERM: "xterm-256color", COLORTERM: "truecolor" },
		}),
	);
});
it("coalesces UTF-16 output, flushes attach, trims and resumes at exact boundaries", () => {
	const { manager, home, ptys } = setup();
	const { terminalId: id } = manager.create(home, 80, 24);
	const events: TerminalEvent[] = [];
	manager.subscribe(id, (e) => events.push(e));
	ptys[0]!.data("a😀");
	ptys[0]!.data("b");
	expect(events).toEqual([]);
	vi.advanceTimersByTime(16);
	expect(events).toEqual([{ type: "output", terminalId: id, data: "a😀b", seq: 4 }]);
	ptys[0]!.data("c");
	expect(manager.attach(id, 4)).toMatchObject({ data: "c", seq: 5, reset: false });
	expect(events.at(-1)).toMatchObject({ data: "c", seq: 5 });
	ptys[0]!.data("x".repeat(200_010));
	expect(events.at(-1)).toMatchObject({ seq: 200_015 });
	expect(manager.attach(id)).toMatchObject({ data: "x".repeat(200_000), seq: 200_015, reset: true });
	expect(manager.attach(id, 15).reset).toBe(false);
	expect(manager.attach(id, 14).reset).toBe(true);
	expect(manager.attach(id, 200_016).reset).toBe(true);
	expect(manager.attach(id, 200_015)).toMatchObject({ data: "", reset: false });
	expect(manager.attach(id, 1.5).reset).toBe(true);
});
it("flushes output before exit, refuses writes, resizes, and notifies lifecycle changes", () => {
	const { manager, home, ptys } = setup();
	const changed = vi.fn();
	manager.onGlobalEvent(changed);
	const { terminalId: id } = manager.create(home, 80, 24);
	const events: TerminalEvent[] = [];
	const unsubscribe = manager.subscribe(id, (e) => events.push(e));
	manager.write(id, "hi");
	expect(ptys[0]!.write).toHaveBeenCalledWith("hi");
	manager.resize(id, 2000, 0);
	expect(ptys[0]!.resize).toHaveBeenCalledWith(1000, 1);
	ptys[0]!.data("last");
	ptys[0]!.exit({ exitCode: 7, signal: 1 });
	expect(events.map((e) => e.type)).toEqual(["output", "exit"]);
	expect(manager.list()[0]).toMatchObject({ status: "exited", exitCode: 7 });
	expect(() => manager.write(id, "x")).toThrow(expect.objectContaining({ code: "conflict" }));
	expect(() => manager.write("unknown", "x")).toThrow(expect.objectContaining({ code: "not_found" }));
	expect(changed).toHaveBeenCalledTimes(2);
	unsubscribe();
	manager.close(id);
	manager.close(id);
	expect(changed).toHaveBeenCalledTimes(3);
});
it("throttles atomic private history, restores exited output and deletes closed history", async () => {
	const { manager, home, ptys, spawn } = setup();
	const { terminalId: id } = manager.create(home, 80, 24);
	const path = join(home, "terminals", `${id}.json`);
	await vi.waitFor(() => expect(JSON.parse(readFileSync(path, "utf8")).seq).toBe(0));
	ptys[0]!.data("persist😀");
	vi.advanceTimersByTime(1999);
	expect(JSON.parse(readFileSync(path, "utf8")).seq).toBe(0);
	vi.advanceTimersByTime(1);
	await vi.waitFor(() => expect(JSON.parse(readFileSync(path, "utf8")).seq).toBe(9));
	if (process.platform !== "win32") {
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(statSync(join(home, "terminals")).mode & 0o777).toBe(0o700);
	}
	expect(readdirSync(join(home, "terminals"))).toEqual([`${id}.json`]);
	ptys[0]!.data("tail");
	ptys[0]!.exit({ exitCode: 0 });
	await vi.waitFor(() => expect(JSON.parse(readFileSync(path, "utf8")).info.status).toBe("exited"));
	await manager.dispose();
	const restored = new TerminalManager(home, spawn);
	managers.push(restored);
	expect(restored.attach(id)).toMatchObject({
		data: "persist😀tail",
		seq: 13,
		reset: true,
		info: { restored: true, status: "exited" },
	});
	expect(() => restored.write(id, "x")).toThrow(expect.objectContaining({ code: "conflict" }));
	restored.close(id);
	await vi.waitFor(() => expect(readdirSync(join(home, "terminals"))).toEqual([]));
});
it("caps each cwd at 20, evicts oldest restored history and trims excess on startup", async () => {
	const { manager, home, spawn, ptys } = setup();
	for (let i = 0; i < 20; i++) {
		manager.create(home, 80, 24);
		vi.advanceTimersByTime(1);
	}
	expect(() => manager.create(home, 80, 24)).toThrow(expect.objectContaining({ code: "conflict" }));
	await vi.waitFor(() =>
		expect(readdirSync(join(home, "terminals")).filter((f) => f.endsWith(".json"))).toHaveLength(20),
	);
	const oldest = manager.list()[0]!;
	for (const pty of ptys) pty.exit({ exitCode: 0 });
	await manager.dispose();
	const restored = new TerminalManager(home, spawn);
	managers.push(restored);
	restored.create(home, 80, 24);
	expect(restored.list()).toHaveLength(20);
	expect(restored.list().some((t) => t.terminalId === oldest.terminalId)).toBe(false);
	await vi.waitFor(() => expect(readdirSync(join(home, "terminals"))).not.toContain(`${oldest.terminalId}.json`));
	const other = mkdtempSync(join(tmpdir(), "argon-cwd-"));
	homes.push(other);
	restored.create(other, 80, 24);
	expect(restored.list(other)).toHaveLength(1);
	const extraId = "00000000-0000-0000-0000-000000000000";
	writeFileSync(
		join(home, "terminals", `${extraId}.json`),
		JSON.stringify({ info: { ...oldest, terminalId: extraId, createdAt: 0 }, buffer: "", seq: 0 }),
	);
	await vi.waitFor(() =>
		expect(readdirSync(join(home, "terminals")).filter((f) => f.endsWith(".json"))).toHaveLength(22),
	);
	for (const pty of ptys) pty.exit({ exitCode: 0 });
	await restored.dispose();
	const again = new TerminalManager(home, spawn);
	managers.push(again);
	expect(again.list(home)).toHaveLength(20);
	expect(readdirSync(join(home, "terminals"))).not.toContain(`${extraId}.json`);
});
it("escalates close and shutdown to SIGKILL and saves final history", async () => {
	const { manager, home, ptys } = setup();
	const first = manager.create(home, 80, 24);
	manager.close(first.terminalId);
	expect(ptys[0]!.kill).toHaveBeenCalledWith("SIGHUP");
	vi.advanceTimersByTime(2000);
	expect(ptys[0]!.kill).toHaveBeenCalledWith("SIGKILL");
	const second = manager.create(home, 80, 24);
	ptys[1]!.data("final");
	const done = manager.dispose();
	await vi.advanceTimersByTimeAsync(2000);
	await done;
	expect(ptys[1]!.kill).toHaveBeenCalledWith("SIGKILL");
	expect(JSON.parse(readFileSync(join(home, "terminals", `${second.terminalId}.json`), "utf8"))).toMatchObject({
		buffer: "final",
		info: { status: "exited" },
	});
});
it.each([0, 7])("preserves exit code %i after a POSIX PTY EIO", (exitCode) => {
	const { manager, home, ptys } = setup();
	const { terminalId } = manager.create(home, 80, 24);
	const events: TerminalEvent[] = [];
	manager.subscribe(terminalId, (event) => events.push(event));
	ptys[0]!.data("last output");
	ptys[0]!.error(Object.assign(new Error("read EIO"), { code: "EIO" }));
	expect(ptys[0]!.kill).not.toHaveBeenCalled();
	expect(manager.list()[0]?.status).toBe("running");
	expect(events).toEqual([]);
	ptys[0]!.exit({ exitCode });
	expect(events).toEqual([
		{ type: "output", terminalId, data: "last output", seq: 11 },
		{ type: "exit", terminalId, exitCode, signal: undefined },
	]);
	expect(manager.attach(terminalId).info).toMatchObject({ status: "exited", exitCode });
});

it("keeps a POSIX PTY running after transient EAGAIN", () => {
	const { manager, home, ptys } = setup();
	const { terminalId } = manager.create(home, 80, 24);
	ptys[0]!.error(Object.assign(new Error("read EAGAIN"), { code: "EAGAIN" }));
	manager.write(terminalId, "echo hello\r");
	expect(ptys[0]!.write).toHaveBeenCalledWith("echo hello\r");
	expect(ptys[0]!.kill).not.toHaveBeenCalled();
	ptys[0]!.data("hello");
	expect(manager.attach(terminalId).data).toBe("hello");
	ptys[0]!.exit({ exitCode: 0 });
});

it("contains PTY errors and gives a clear unavailable error", async () => {
	const { manager, home, ptys } = setup();
	const info = manager.create(home, 80, 24);
	ptys[0]!.kill.mockImplementation(() => {
		throw new Error("kill failed");
	});
	expect(() => ptys[0]!.error(new Error("PTY failure"))).not.toThrow();
	expect(() => manager.write(info.terminalId, "x")).toThrow(expect.objectContaining({ code: "conflict" }));
	const unavailable = new TerminalManager(home);
	managers.push(unavailable);
	expect(unavailable.available).toBe(false);
	expect(() => unavailable.list()).toThrow("Terminal support unavailable");
});
it("runs echo in a real PTY", async (context) => {
	const spawn = await loadTerminalSpawn();
	if (!spawn) {
		context.skip();
		return;
	}
	const home = mkdtempSync(join(tmpdir(), "argon-real-pty-"));
	homes.push(home);
	const manager = new TerminalManager(home, spawn, { ...process.env, SHELL: "/nonexistent-argon-shell" });
	managers.push(manager);
	const info = manager.create(home, 80, 24);
	const exited = new Promise<void>((resolve) =>
		manager.subscribe(info.terminalId, (e) => {
			if (e.type === "exit") resolve();
		}),
	);
	manager.write(info.terminalId, "echo argon-pty-smoke; exit\r");
	await exited;
	expect(manager.attach(info.terminalId).data).toContain("argon-pty-smoke");
	expect(manager.list()[0]?.exitCode).toBe(0);
}, 10_000);

it("falls back from an unavailable POSIX shell and from PowerShell to COMSPEC", () => {
	const { home, spawn } = setup();

	const posix = new TerminalManager(home, spawn, { SHELL: "/missing" }, "linux");
	managers.push(posix);
	posix.create(home, 80, 24);
	expect(spawn.mock.calls.slice(0, 2).map((call) => call.slice(0, 2))).toEqual([["/bin/bash", ["-l"]]]);
	spawn.mockClear();
	spawn.mockImplementationOnce(() => {
		throw new Error("missing PowerShell");
	});
	const windows = new TerminalManager(home, spawn, { COMSPEC: "C:\\Windows\\System32\\cmd.exe" }, "win32");
	managers.push(windows);
	windows.create(home, 80, 24);
	expect(spawn.mock.calls.map((call) => call.slice(0, 2))).toEqual([
		["powershell.exe", []],
		["C:\\Windows\\System32\\cmd.exe", []],
	]);
});

it("does not resurrect history when closed during an asynchronous save", async () => {
	const { manager, home, ptys } = setup();
	const { terminalId } = manager.create(home, 80, 24);
	ptys[0]!.data("pending history");
	await Promise.resolve();
	manager.close(terminalId);
	const done = manager.dispose();
	await vi.runAllTimersAsync();
	await done;
	expect(readdirSync(join(home, "terminals"))).toEqual([]);
});

it("runs agent commands in reusable PTYs, yields on long commands, and cleans up on session close", async () => {
	const { manager, home, ptys } = setup();
	const run1Promise = manager.runAgentCommand({
		sessionId: "sess-1",
		cwd: home,
		command: "echo hello",
		yieldMs: 5000,
		sandboxed: false,
	});
	await Promise.resolve();
	expect(ptys).toHaveLength(1);
	const written1 = ptys[0]!.write.mock.calls.map((c) => c[0]).join("");
	const match1 = /__ARGON_DONE_([a-f0-9]+)__/.exec(written1);
	expect(match1).not.toBeNull();
	ptys[0]!.data(`hello\n__ARGON_DONE_${match1![1]}__0__\n`);
	const res1 = await run1Promise;
	expect(res1.status).toBe("completed");
	expect(res1.exitCode).toBe(0);
	expect(res1.output).toContain("hello");
	expect(manager.getTerminalInfo(res1.terminalId)?.owner).toBe("agent");
	expect(manager.getTerminalInfo(res1.terminalId)?.busy).toBe(false);

	// Reuses the idle agent terminal for the next command in the same session.
	const run2Promise = manager.runAgentCommand({
		sessionId: "sess-1",
		cwd: home,
		command: "sleep 10",
		yieldMs: 500,
		sandboxed: false,
	});
	await Promise.resolve();
	expect(ptys).toHaveLength(1);
	ptys[0]!.data("still running...\n");
	await vi.advanceTimersByTimeAsync(500);
	const res2 = await run2Promise;
	expect(res2.status).toBe("running");
	expect(res2.terminalId).toBe(res1.terminalId);
	expect(manager.getTerminalInfo(res2.terminalId)?.busy).toBe(true);

	// Concurrent command spawns a second agent terminal while the first is busy.
	const run3Promise = manager.runAgentCommand({
		sessionId: "sess-1",
		cwd: home,
		command: "pwd",
		yieldMs: 5000,
		sandboxed: false,
	});
	await Promise.resolve();
	expect(ptys).toHaveLength(2);
	const match3 = /__ARGON_DONE_([a-f0-9]+)__/.exec(ptys[1]!.write.mock.calls.map((c) => c[0]).join(""));
	ptys[1]!.data(`${home}\n__ARGON_DONE_${match3![1]}__0__\n`);
	const res3 = await run3Promise;
	expect(res3.status).toBe("completed");
	expect(res3.terminalId).not.toBe(res1.terminalId);

	// Follow up via writeAgentStdin on the first running terminal.
	const match2 = /__ARGON_DONE_([a-f0-9]+)__/.exec(String(ptys[0]!.write.mock.calls.at(-1)?.[0] ?? ""));
	const stdinPromise = manager.writeAgentStdin({
		sessionId: "sess-1",
		terminalId: res2.terminalId,
		chars: "\x03",
		yieldMs: 5000,
	});
	ptys[0]!.data(`^C\n__ARGON_DONE_${match2![1]}__130__\n`);
	const stdinRes = await stdinPromise;
	expect(stdinRes.status).toBe("completed");
	expect(stdinRes.exitCode).toBe(130);

	// Session close disposes all agent terminals owned by that session.
	manager.closeSessionAgentTerminals("sess-1");
	expect(manager.list(home).filter((t) => t.owner === "agent")).toEqual([]);
});
