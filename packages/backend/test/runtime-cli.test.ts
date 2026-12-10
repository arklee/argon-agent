import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION } from "@argon/shared";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { isHeld } from "../src/remote/runtime/lock.ts";

const main = resolve(import.meta.dirname, "../src/main.ts");
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function kill(child: ChildProcess) {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const closed = once(child, "close");
	child.kill("SIGKILL");
	await closed;
}

async function fixture() {
	const home = await mkdtemp(join(tmpdir(), "ar-cli-"));
	cleanups.push(() => rm(home, { recursive: true, force: true }));
	const env: NodeJS.ProcessEnv = {
		// Runtime configuration must not leak in from the hosting Argon session.
		...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("ARGON_"))),
		ARGON_HOME: home,
		ARGON_LOG_LEVEL: "warn",
		ARGON_SOCKET: join(home, "run", "s"),
		MAGPIE_PI_STATE: join(home, "magpie"),
		// Exercise detached startup, without creating services in the developer's user manager.
		DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(home, "no-session-bus")}`,
		XDG_RUNTIME_DIR: home,
		// Keep login initialization deterministic and avoid importing the developer's credentials.
		SHELL: "/bin/sh",
		ARGON_RUNTIME_MODE: undefined,
		ARGON_RUNTIME_PERSISTENT: undefined,
	};
	const cli = async (command: string, args: string[] = [], timeout = 15_000) => {
		const child = spawn(process.execPath, ["--import", "tsx", main, command, "--home", home, ...args], { env });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (data) => {
			stdout += data;
		});
		child.stderr.on("data", (data) => {
			stderr += data;
		});
		const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
		try {
			const [code, signal] = await once(child, "close");
			if (signal) {
				const log = await readFile(join(home, "logs/backend.log"), "utf8").catch(() => "");
				throw new Error(`${command} timed out: ${stderr}\n${log}`);
			}
			expect(stdout.trim().split("\n"), stderr).toHaveLength(1);
			return { code, value: JSON.parse(stdout), stderr };
		} finally {
			clearTimeout(timer);
		}
	};
	cleanups.push(async () => {
		const info = await readFile(join(home, "run/service.json"), "utf8")
			.then(JSON.parse)
			.catch(() => undefined);
		if (info && (await isHeld(join(home, "run/owner.lock")))) {
			try {
				process.kill(info.pid, "SIGKILL");
			} catch {}
			await cli("wait-stopped", ["--timeout", "2"]);
		}
	});
	return { home, env, cli };
}

describe.skipIf(process.platform === "win32")("remote runtime CLI", () => {
	it("reports unsupported when neither owner lock helper is installed", async () => {
		const { cli, env } = await fixture();
		env.PATH = "";
		for (const command of ["start", "serve"]) {
			expect(await cli(command)).toMatchObject({ code: 4, value: { ok: false, code: "unsupported" } });
		}
	});
	it("version and argument errors are JSON and leave the home untouched", async () => {
		const { cli, home } = await fixture();
		expect(await cli("version")).toMatchObject({
			code: 0,
			value: {
				ok: true,
				version: "dev",
				protocolVersion: PROTOCOL_VERSION,
				minProtocolVersion: MIN_PROTOCOL_VERSION,
				platform: process.platform,
				arch: process.arch,
			},
		});
		for (const [command, args] of [
			["bogus", []],
			["start", ["--oops"]],
			["wait-stopped", ["--timeout", "-1"]],
			["status", ["--home", home]],
		] as [string, string[]][]) {
			expect(await cli(command, args)).toMatchObject({ code: 2, value: { ok: false, code: "bad_arguments" } });
		}
		expect(await cli("status")).toMatchObject({ code: 0, value: { running: false, reachable: false } });
		expect(await cli("wait-stopped", ["--timeout", "0"])).toMatchObject({ code: 0, value: { stopped: true } });
		await expect(lstat(join(home, "run"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("starts, reuses the token, authenticates, rejects a second owner, and stops completely", async () => {
		const { cli, home } = await fixture();
		const first = await cli("start");
		expect(first, JSON.stringify(first)).toMatchObject({
			code: 0,
			value: { ok: true, reused: false, version: "dev", persistent: expect.any(Boolean) },
		});
		const info = first.value;
		expect(await cli("status")).toMatchObject({ code: 0, value: { running: true, reachable: true, pid: info.pid } });
		expect(await cli("start")).toMatchObject({ code: 0, value: { reused: true, token: info.token, pid: info.pid } });
		expect((await lstat(join(home, "run"))).mode & 0o777).toBe(0o700);
		expect((await lstat(join(home, "run/token"))).mode & 0o777).toBe(0o600);
		const ws = new WebSocket("ws://localhost/", { createConnection: () => connect(info.socket) });
		try {
			await once(ws, "open");
			const welcome = once(ws, "message");
			ws.send(
				JSON.stringify({
					kind: "hello",
					token: info.token,
					protocolVersion: PROTOCOL_VERSION,
					clientName: "runtime-test",
				}),
			);
			expect(JSON.parse(String((await welcome)[0])).kind).toBe("welcome");
		} finally {
			ws.terminate();
		}
		expect(await cli("serve")).toMatchObject({ code: 5, value: { code: "locked" } });
		expect(await cli("wait-stopped", ["--timeout", "0"])).toMatchObject({ code: 6, value: { code: "timeout" } });
		expect(await cli("stop")).toMatchObject({ code: 0, value: { stopping: true } });
		expect(await cli("wait-stopped", ["--timeout", "5"])).toMatchObject({ code: 0, value: { stopped: true } });
		expect(await cli("status")).toMatchObject({ code: 0, value: { running: false, reachable: false } });
		expect(await isHeld(join(home, "run/owner.lock"))).toBe(false);
		expect(await cli("stop")).toMatchObject({ code: 0, value: { stopping: false } });
		// stop --force waits for the owner lock itself, and treats "nothing running" as stopped.
		expect(await cli("stop", ["--force"])).toMatchObject({ code: 0, value: { stopped: true } });
		expect(await cli("start")).toMatchObject({ code: 0, value: { ok: true, reused: false } });
		expect(await cli("stop", ["--force", "--timeout", "5"])).toMatchObject({ code: 0, value: { stopped: true } });
		expect(await isHeld(join(home, "run/owner.lock"))).toBe(false);
	}, 40_000);

	it("exits within ten seconds when the owner inode is replaced", async () => {
		const { home, env } = await fixture();
		const child = spawn(process.execPath, ["--import", "tsx", main, "serve", "--home", home], { env, stdio: "ignore" });
		cleanups.push(() => kill(child));
		const exited = once(child, "exit");
		await expect
			.poll(
				async () => {
					if (child.exitCode !== null) throw new Error(await readFile(join(home, "logs/backend.log"), "utf8"));
					return readFile(join(home, "run/service.json"), "utf8").then(
						() => true,
						() => false,
					);
				},
				{ timeout: 12_000, interval: 100 },
			)
			.toBe(true);
		const replacement = join(home, "run/new.lock");
		await writeFile(replacement, "", { mode: 0o600 });
		await rename(replacement, join(home, "run/owner.lock"));
		await expect.poll(() => child.exitCode, { timeout: 10_000, interval: 100 }).toBe(1);
		await exited;
	}, 23_000);

	it("refuses symlink locks and reports held but unreachable without cleaning up", async () => {
		const { home, env, cli } = await fixture();
		await mkdir(join(home, "run"), { mode: 0o700 });
		const path = join(home, "run/owner.lock");
		const target = join(home, "target");
		await writeFile(target, "sentinel", { mode: 0o600 });
		await symlink(target, path);
		expect(await cli("serve")).toMatchObject({ code: 1, value: { ok: false } });
		expect(await readFile(target, "utf8")).toBe("sentinel");
		await rm(path);
		await writeFile(path, "", { mode: 0o600 });
		await chmod(path, 0o600);
		const module = resolve(import.meta.dirname, "../src/remote/runtime/lock.ts");
		const script = `import {tryAcquire} from ${JSON.stringify(module)}; const lock = await tryAcquire(process.argv[1]); console.log(lock.helper); setInterval(() => void lock.ownerIsCurrent(), 1000);`;
		const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, path], { env });
		cleanups.push(() => kill(child));
		const [helper] = await once(child.stdout, "data");
		expect(["flock", "perl"]).toContain(String(helper).trim());
		if (process.platform === "darwin") expect(String(helper).trim()).toBe("perl");
		// A written service.json means the owner finished starting; a dead socket then means it is stuck.
		// (Without service.json, start waits for an owner that is still coming up.)
		await writeFile(
			join(home, "run/service.json"),
			JSON.stringify({
				pid: child.pid,
				version: "dev",
				mode: "detached",
				persistent: true,
				socket: join(home, "missing.sock"),
				startedAt: new Date().toISOString(),
			}),
			{ mode: 0o600 },
		);
		expect(await cli("start")).toMatchObject({ code: 3, value: { code: "unreachable" } });
		// stop must not trust service.json alone (macOS cannot check the pid's descriptors).
		await rm(join(home, "run/service.json"));
		expect(await cli("stop")).toMatchObject({ code: 3, value: { code: "unreachable" } });
		expect(await isHeld(path)).toBe(true);
		await kill(child);
		expect(await isHeld(path)).toBe(false);
	});
});
