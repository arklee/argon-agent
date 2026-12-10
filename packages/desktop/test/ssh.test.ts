import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, type ServerFrame } from "@argon/shared";
import { afterEach, expect, it, vi } from "vitest";
import { createConnections, readConnections, writeConnections } from "../src/connections.ts";
import { classifySshFailure, createSsh, parseSshTarget, readSshHosts, sshOptions } from "../src/ssh.ts";

const dirs: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function directory() {
	const dir = await mkdtemp(join(tmpdir(), "argon-ssh-"));
	dirs.push(dir);
	return dir;
}

it("discovers literal aliases, quoted fields, includes and skips Match without executing anything", async () => {
	const dir = await directory();
	await mkdir(join(dir, "conf"));
	await writeFile(
		join(dir, "config"),
		`Host "one" two *.example !excluded x? -bad
 HostName = "server.example" # comment
 User 'alice'
 Port 2222
 Match exec "touch SHOULD_NOT_EXIST"
 HostName ignored
 Include ignored.conf
 Host next
 Include "conf/*.conf"
`,
	);
	await writeFile(join(dir, "ignored.conf"), "Host hidden\n");
	await writeFile(join(dir, "conf/a.conf"), 'User "bob"\nHost nested\nHostName "nested.example"\nInclude cycle\n');
	await writeFile(join(dir, "cycle"), "Include cycle\nHost after-cycle\n");
	const hosts = await readSshHosts(join(dir, "config"), dir);
	expect(hosts.map((h) => h.alias)).toEqual(["one", "two", "next", "nested", "after-cycle"]);
	expect(hosts[0]).toEqual({ alias: "one", hostname: "server.example", user: "alice", port: 2222, added: false });
	expect(hosts[2]?.user).toBe("bob");
	expect(hosts[3]?.hostname).toBe("nested.example");
});

it("parses ssh -G output and validates the complete target", () => {
	expect(parseSshTarget("host alias\nhostname example.org\nuser me\nport 22\n")).toEqual({
		hostname: "example.org",
		user: "me",
		port: 22,
	});
	for (const output of ["", "hostname x\nuser y\nport 0", "hostname x\nuser y\nport 65536", "hostname x\nport 22"])
		expect(() => parseSshTarget(output)).toThrow("Invalid SSH target");
});
it.each([
	[255, "Permission denied (publickey).", "auth", true],
	[255, "Host key verification failed.", "host_key", true],
	[255, "WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!", "host_key_changed", true],
	[255, "No ED25519 host key is known for host", "host_key", true],
	[255, "Could not resolve hostname x", "network", false],
	[255, "Connection refused", "network", false],
	[255, "Connection timed out", "network", false],
	[255, "No route to host", "network", false],
	[255, "kex_exchange_identification: read: Connection reset by peer", "network", false],
	[127, "sh: .argon/current/bin/argon: not found", "runtime_missing", true],
	[1, ".argon/current/bin/argon: not found", "runtime_missing", true],
	[4, "", "unsupported", true],
	[3, "", "unreachable", false],
	[6, "", "start_timeout", false],
	[5, "", "service_failed", false],
	[1, "token=secret DO NOT SHOW THIS", "service_failed", false],
] as const)("classifies %s / %s", (code, stderr, failure, fatal) => {
	const error = classifySshFailure(code, stderr, { ok: false, code: "unsupported" });
	expect(error).toMatchObject({ failure, fatal });
	expect(error.message).not.toMatch(/secret|DO NOT SHOW/);
	expect(error.message.split("\n")).toHaveLength(1);
});

it("classifies canceled interactive prompts as auth_canceled", () => {
	expect(classifySshFailure(255, "Permission denied", undefined, { canceled: true })).toMatchObject({
		failure: "auth_canceled",
		fatal: true,
	});
});

it("migrates activeId-only files and preserves private atomic writes", async () => {
	const path = join(await directory(), "connections.json");
	await writeFile(path, '{"activeId":"dev-remote"}');
	const old = await readConnections(path);
	expect(old).toEqual({ activeId: "dev-remote", connections: [], identities: {} });
	await writeConnections(path, old);
	expect((await stat(path)).mode & 0o777).toBe(0o600);
	const manager = await createConnections(
		path,
		false,
		"/bridge",
		{ ARGON_DEV_REMOTE_SOCKET: "/socket", ARGON_DEV_REMOTE_TOKEN: "secret" },
		() => {},
	);
	expect(manager.activeId).toBe("dev-remote");
	await expect(manager.remove("dev-remote")).rejects.toThrow();
	await expect(manager.remove("local")).rejects.toThrow();
	await manager.switchTo("local");
	await manager.remove("dev-remote");
	expect(manager.connections.map((c) => c.id)).toEqual(["local"]);
	expect(await readFile(path, "utf8")).not.toContain("secret");
});

const target = { hostname: "example.org", user: "me", port: 22 };
function welcome(id: string) {
	return { kind: "welcome", protocolVersion: PROTOCOL_VERSION, environment: { id } } as Extract<
		ServerFrame,
		{ kind: "welcome" }
	>;
}
it("learns environment identity and requires active explicit confirmation to replace it", async () => {
	const path = join(await directory(), "connections.json");
	await writeConnections(path, {
		activeId: "ssh:test",
		connections: [{ id: "ssh:test", kind: "ssh", alias: "test", label: "test", target }],
		identities: { "ssh:test": { target } },
	});
	const manager = await createConnections(path, false, "/bridge", {}, () => {});
	expect(await manager.inspectWelcome("ssh:test", welcome("first"))).toBeUndefined();
	expect((await readConnections(path)).identities["ssh:test"]?.environmentId).toBe("first");
	expect(await manager.inspectWelcome("ssh:test", welcome("second"))).toMatchObject({
		failure: "identity_changed",
		fatal: true,
	});
	expect(manager.identityChange).toMatchObject({
		expected: { environmentId: "first" },
		actual: { environmentId: "second" },
	});
	await manager.switchTo("local");
	await expect(manager.confirmIdentity("ssh:test")).rejects.toThrow();
	await manager.switchTo("ssh:test");
	await manager.confirmIdentity("ssh:test");
	expect(manager.identityChange).toBeUndefined();
	expect(await manager.inspectWelcome("ssh:test", welcome("second"))).toBeUndefined();
	await expect(manager.confirmIdentity("ssh:test")).rejects.toThrow();
});

it("uses main's PATH, fixes safe ssh options and ignores dev config when packaged", () => {
	const env = { PATH: "/terminal/bin", ARGON_SSH_CONFIG: "/dev/config" };
	const dev = createSsh(false, env).bridge("host");
	expect(dev).toMatchObject({ command: "ssh", env });
	expect(dev.args).toEqual(["-F", "/dev/config", ...sshOptions, "host", ".argon/current/bin/argon", "bridge"]);
	expect(createSsh(true, env).bridge("host").args).not.toContain("-F");
});

it("checks targets on reconnect, confirms replacements, and keeps tokens out of saved state", async () => {
	const dir = await directory();
	const config = join(dir, "config");
	const control = join(dir, "control.json");
	const executable = join(dir, "ssh");
	await writeFile(config, "Host test\n");
	// A local fake executable exercises the real argv/PATH/capture path without a network or ssh daemon.
	await writeFile(
		executable,
		`#!${process.execPath}\nconst fs = require('node:fs'); const c = JSON.parse(fs.readFileSync(process.env.SSH_TEST_CONTROL, 'utf8')); if (process.argv.includes('-G')) process.stdout.write('hostname ' + c.host + '\\nuser me\\nport 22\\n'); else process.stdout.write(JSON.stringify(c.report));`,
		{ mode: 0o700 },
	);
	const env = { ...process.env, PATH: dir, ARGON_SSH_CONFIG: config, SSH_TEST_CONTROL: control };
	const report = {
		ok: true,
		token: "secret-test-token",
		protocolVersion: PROTOCOL_VERSION,
		minProtocolVersion: MIN_PROTOCOL_VERSION,
		persistent: false,
		warning: "kill-user-processes",
	};
	await writeFile(control, JSON.stringify({ host: "first", report }));
	const states: unknown[] = [];
	const path = join(dir, "connections.json");
	const manager = await createConnections(path, false, "/bridge", env, (state) => states.push(state));
	await expect(manager.addSsh("-bad")).rejects.toThrow("Unknown SSH alias");
	await expect(manager.addSsh("unknown")).rejects.toThrow("Unknown SSH alias");
	const entry = await manager.addSsh("test");
	await expect(manager.addSsh("test")).rejects.toThrow("already added");
	expect(await manager.sshHosts()).toEqual([{ alias: "test", added: true }]);
	await manager.switchTo(entry.id);
	const resolved = await manager.resolveTarget(entry.id);
	expect(await resolved?.token()).toBe(report.token);
	expect(states).toEqual([
		{ connectionId: entry.id, state: "connecting", step: "starting" },
		{ connectionId: entry.id, state: "connecting", step: "bridging" },
	]);
	expect(manager.mergeLink({ connectionId: entry.id, state: "connected" })).toMatchObject({
		persistent: false,
		warning: "kill-user-processes",
	});
	await manager.inspectWelcome(entry.id, welcome("old-env"));
	await writeFile(control, JSON.stringify({ host: "second", report }));
	await expect(manager.resolveTarget(entry.id)).rejects.toMatchObject({ failure: "identity_changed", fatal: true });
	expect(manager.identityChange).toMatchObject({
		expected: { target: { hostname: "first" }, environmentId: "old-env" },
		actual: { target: { hostname: "second" } },
	});
	await manager.confirmIdentity(entry.id);
	expect((await readConnections(path)).identities[entry.id]?.environmentId).toBeUndefined();
	expect(await manager.resolveTarget(entry.id)).toBeDefined();
	expect(await manager.inspectWelcome(entry.id, welcome("new-env"))).toBeUndefined();
	expect(await readFile(path, "utf8")).not.toContain(report.token);
	await writeFile(
		control,
		JSON.stringify({ host: "second", report: { ...report, protocolVersion: 9, minProtocolVersion: 8 } }),
	);
	await expect(manager.resolveTarget(entry.id)).rejects.toMatchObject({
		failure: "incompatible",
		fatal: true,
		message: `desktop: Remote protocol 8–9; desktop ${MIN_PROTOCOL_VERSION}–${PROTOCOL_VERSION}`,
	});
});

it("keeps restarting non-fatal while suspended, surfaces stop_unconfirmed on failure, and clears it on retry", async () => {
	const dir = await directory();
	const config = join(dir, "config");
	const control = join(dir, "control.json");
	const executable = join(dir, "ssh");
	await writeFile(config, "Host orb\n");
	await writeFile(
		executable,
		`#!${process.execPath}\nconst fs = require('node:fs'); const c = JSON.parse(fs.readFileSync(process.env.SSH_TEST_CONTROL, 'utf8')); if (process.argv.includes('-G')) process.stdout.write('hostname orb.local\\nuser dev\\nport 22\\n'); else if (c.fail) { process.stderr.write('Connection refused\\n'); process.exit(255); } else process.stdout.write(JSON.stringify(c.report));`,
		{ mode: 0o700 },
	);
	const env = { ...process.env, PATH: dir, ARGON_SSH_CONFIG: config, SSH_TEST_CONTROL: control };
	const report = {
		ok: true,
		token: "orb-token",
		version: "0.1.10",
		installedVersion: "0.1.12",
		protocolVersion: PROTOCOL_VERSION,
		minProtocolVersion: MIN_PROTOCOL_VERSION,
		persistent: true,
	};
	await writeFile(control, JSON.stringify({ fail: false, report }));

	let phase: "restarting" | "failed" | undefined = "restarting";
	const emitted: unknown[] = [];
	const versions: Array<[string, string, string | undefined]> = [];
	const manager = await createConnections(
		join(dir, "connections.json"),
		false,
		"/bridge",
		env,
		(s) => emitted.push(s),
		"darwin",
		{
			maintenancePhase: () => phase,
			onRemoteVersion: (id, running, installed) => versions.push([id, running, installed]),
		},
	);
	const entry = await manager.addSsh("orb");
	await manager.switchTo(entry.id);

	// 1. During active restart: suspended reconnects report non-fatal `restarting` (never fatal `Stop not confirmed`).
	await manager.suspend(entry.id, true);
	await expect(manager.resolveTarget(entry.id)).rejects.toMatchObject({
		failure: "restarting",
		fatal: false,
	});
	expect(emitted.at(-1)).toEqual({ connectionId: entry.id, state: "connecting", step: "restarting" });

	// 2. If wait-stopped actually fails, next attempt becomes fatal `stop_unconfirmed`.
	phase = "failed";
	await expect(manager.resolveTarget(entry.id)).rejects.toMatchObject({
		failure: "stop_unconfirmed",
		fatal: true,
	});

	// 3. Explicit retry() clears suspension so reconnecting succeeds and learns both running & installed versions.
	await manager.retry(entry.id);
	await expect(manager.resolveTarget(entry.id)).resolves.toBeDefined();
	expect(versions).toEqual([[entry.id, "0.1.10", "0.1.12"]]);

	// 4. Preserve lastFailure across reconnect attempts so UI banners never flicker between states.
	await writeFile(control, JSON.stringify({ fail: true, report }));
	await expect(manager.resolveTarget(entry.id)).rejects.toMatchObject({ failure: "network", fatal: false });
	emitted.length = 0;
	await expect(manager.resolveTarget(entry.id)).rejects.toMatchObject({ failure: "network", fatal: false });
	expect(emitted[0]).toMatchObject({
		connectionId: entry.id,
		state: "connecting",
		step: "starting",
		lastFailure: { failure: "network", reason: "SSH connection refused" },
	});
});
