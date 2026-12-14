import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChunkedUploads } from "../src/chunked-upload.ts";
import { supportsCodexTools } from "../src/codex-support.ts";
import { InteractionBroker } from "../src/interactions.ts";
import { ArgonSandbox, domainMatches, NetworkAttribution, validateAllowedDomains } from "../src/sandbox.ts";
import { isPrivateOrLoopbackIp } from "../src/sandbox-domain.ts";
import { classifySandboxOutcome } from "../src/sandbox-driver.ts";
import {
	BWRAP_DENIAL_SIGNATURES,
	BWRAP_RUNNER_FAILURE_RULES,
	buildBwrapArgs,
	wrapBwrap,
} from "../src/sandbox-linux.ts";
import { buildSeatbeltProfile } from "../src/sandbox-macos.ts";
import { canonicalPath, effectiveMode, SandboxPolicy, sandboxSupport } from "../src/sandbox-policy.ts";
import { SandboxProxy } from "../src/sandbox-proxy.ts";
import { ArgonSettingsStore } from "../src/settings.ts";

const dirs: string[] = [];
function fixture() {
	const root = canonicalPath(mkdtempSync(join(tmpdir(), "argon-sandbox-")));
	dirs.push(root);
	const cwd = join(root, "project");
	const home = join(root, "home");
	const argon = join(home, ".argon");
	const temp = join(root, "temp");
	for (const dir of [cwd, argon, temp]) mkdirSync(dir, { recursive: true });
	return { root, cwd, home, argon, temp, policy: () => new SandboxPolicy(cwd, argon, home, [temp]) };
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	vi.restoreAllMocks();
});

it("resolves nonexistent descendants and rejects symlink escapes, including dangling links", () => {
	const f = fixture();
	symlinkSync(f.home, join(f.cwd, "escape"));
	symlinkSync(join(f.home, "missing"), join(f.cwd, "broken"));
	const policy = f.policy();
	expect(policy.canWrite("new/sub/file")).toBe(true);
	expect(policy.canWrite(join(f.temp, "file"))).toBe(true);
	expect(policy.canWrite("../project-other/file")).toBe(false);
	expect(policy.canWrite("escape/file")).toBe(false);
	expect(policy.canWrite("broken/file")).toBe(false);
	expect(canonicalPath(join(f.cwd, "escape/new/file"))).toBe(join(f.home, "new/file"));
});

it("protects metadata, gitdir targets, shell configuration and secret paths", () => {
	const f = fixture();
	const gitdir = join(f.temp, "metadata");
	mkdirSync(gitdir);
	writeFileSync(join(f.cwd, ".git"), `gitdir: ${gitdir}\n`);
	symlinkSync(gitdir, join(f.cwd, "git-alias"));
	symlinkSync(f.argon, join(f.cwd, "secrets"));
	const policy = f.policy();
	for (const path of [
		".git",
		".argon/settings.json",
		".pi/settings.json",
		".mcp.json",
		"sub/.git/config",
		"sub/.GiT/config",
		"@.argon/settings.json",
		"git-alias/config",
		join(gitdir, "config"),
		join(f.home, ".zshrc"),
	])
		expect(policy.canWrite(path), path).toBe(false);
	for (const path of [
		"secrets/agent/auth.json",
		"~/.ssh/key",
		"~/.npmrc",
		"@~/.npmrc",
		`file://${f.home}/.npmrc`,
		"~/.pi/agent/auth.json",
		"~/.aws/credentials",
		"~/.docker/config.json",
	])
		expect(policy.canRead(path), path).toBe(false);
	expect(policy.canRead("src/index.ts")).toBe(true);
	expect(policy.canRead(f.home, true)).toBe(false);
	expect(policy.canRead(f.root, true)).toBe(false);
	expect(policy.canRead(f.cwd, true)).toBe(true);

	const sbpl = buildSeatbeltProfile(policy, { proxyPort: 9999 });
	expect(sbpl).toContain(`(allow file-write* (subpath ${JSON.stringify(f.cwd)}))`);
	expect(sbpl).toContain(`(deny file-read* (subpath ${JSON.stringify(f.argon)}))`);
	expect(sbpl).toContain('(allow network-outbound (remote ip "localhost:9999"))');

	const bwrapArgs = buildBwrapArgs(policy);
	expect(bwrapArgs).toContain("--ro-bind");
	expect(bwrapArgs).toContain(f.cwd);
	expect(bwrapArgs).toContain("--tmpfs");
	expect(bwrapArgs).toContain(f.argon);
});

it("only enables Unified Exec with matching platform sandboxes", () => {
	const seatbelt = sandboxSupport("darwin", { seatbelt: () => ({ ok: true }) });
	expect(supportsCodexTools(seatbelt, "darwin")).toBe(true);
	expect(supportsCodexTools({ ...seatbelt, networkIsolation: false }, "darwin")).toBe(false);
	const linux = sandboxSupport("linux", { bwrap: () => ({ ok: true }) });
	expect(supportsCodexTools(linux, "linux")).toBe(true);
	expect(supportsCodexTools({ ...linux, networkIsolation: false }, "linux")).toBe(false);
	expect(supportsCodexTools(linux, "darwin")).toBe(false);
	const windows = sandboxSupport("win32");
	expect(supportsCodexTools(windows, "win32")).toBe(true);
	expect(supportsCodexTools({ ...windows, supported: false }, "win32")).toBe(false);
	expect(supportsCodexTools(linux, "win32")).toBe(false);
	expect(supportsCodexTools(seatbelt, "win32")).toBe(false);
});

it("reports platform support accurately and keeps unavailability distinct from initialization failure", () => {
	expect(sandboxSupport("darwin", { seatbelt: () => ({ ok: true }) })).toEqual({
		supported: true,
		mechanism: "seatbelt",
		enforcement: "full",
		networkIsolation: true,
	});
	expect(sandboxSupport("linux", { bwrap: () => ({ ok: true }) })).toEqual({
		supported: true,
		mechanism: "bwrap",
		enforcement: "partial",
		networkIsolation: true,
	});
	expect(sandboxSupport("linux", { bwrap: () => ({ ok: false, reason: "bwrap missing" }) })).toEqual({
		supported: false,
		reason: "bwrap missing",
	});
	expect(sandboxSupport("win32")).toEqual({
		supported: true,
		mechanism: "windows-acl",
		enforcement: "partial",
		networkIsolation: false,
	});
	expect(sandboxSupport("freebsd").supported).toBe(false);
	expect(effectiveMode("workspace-write", sandboxSupport("freebsd"))).toBe("workspace-write");
	expect(
		effectiveMode("read-only", { ...sandboxSupport("darwin", { seatbelt: () => ({ ok: true }) }), reason: "init err" }),
	).toBe("read-only");
});

it("migrates legacy settings and allows all modes even when OS sandbox is unavailable", async () => {
	const { argon } = fixture();
	writeFileSync(join(argon, "settings.json"), JSON.stringify({ permissions: { defaultMode: "ask", rules: [] } }));
	const unsupported = sandboxSupport("linux", { bwrap: () => ({ ok: false, reason: "bwrap not installed" }) });
	const settings = new ArgonSettingsStore(argon, undefined, unsupported);
	await settings.load();
	expect(settings.defaultPermissionMode).toBe("workspace-write");
	expect(settings.get().permissions.defaultMode).toBe("workspace-write");
	expect(settings.get().sandbox.allowedDomains).toEqual([]);
	await settings.update({ permissions: { defaultMode: "read-only", rules: [] } });
	expect(settings.defaultPermissionMode).toBe("read-only");
	await Promise.all([settings.addAllowedDomain("one.example"), settings.addAllowedDomain("two.example")]);
	expect(JSON.parse(readFileSync(join(argon, "settings.json"), "utf8")).sandbox.allowedDomains).toEqual([
		"one.example",
		"two.example",
	]);
	await expect(settings.update({ sandbox: { allowedDomains: ["*"] } })).rejects.toThrow();
});

function session(id: string, answer: "allow" | "allow_session" | "allow_always" | "deny" = "deny") {
	const requested = vi.fn();
	const broker = new InteractionBroker({
		onRequested(interaction) {
			requested(interaction);
			queueMicrotask(() => broker.respond(interaction.id, { decision: answer }));
		},
		onResolved() {},
	});
	return { id, cwd: process.cwd(), broker, allowedDomains: new Set<string>(), requested };
}

it("attributes concurrent commands by token first, with latest-start fallback", () => {
	const attribution = new NetworkAttribution();
	const a = session("a");
	const b = session("b");
	const callA = attribution.start({ session: a, toolCallId: "a1" });
	const callA2 = attribution.start({ session: a, toolCallId: "a2" });
	expect(attribution.select()).toMatchObject({ ambiguous: false, call: { toolCallId: "a2" } });
	const callB = attribution.start({ session: b, toolCallId: "b1" });
	// Heuristic without token is ambiguous, but exact token resolves deterministically.
	expect(attribution.select()).toMatchObject({ ambiguous: true, call: { toolCallId: "b1" } });
	expect(attribution.select(callA.token)).toMatchObject({ ambiguous: false, call: { toolCallId: "a1" } });
	callA.finish();
	callA2.finish();
	callB.finish();
	expect(attribution.select()).toMatchObject({ ambiguous: true, call: { toolCallId: "b1" } });
	attribution.forget("b");
	expect(attribution.select().call).toBeUndefined();
});

it("keeps host grants session-local, persists always, and denies cancellation", async () => {
	const { argon } = fixture();
	const settings = new ArgonSettingsStore(
		argon,
		undefined,
		sandboxSupport("darwin", { seatbelt: () => ({ ok: true }) }),
	);
	const sandbox = new ArgonSandbox(settings);
	const a = session("a", "allow_session");
	const { token, finish } = sandbox.attribution.start({ session: a, toolCallId: "a1" });
	expect(await sandbox.askNetwork("example.com", 443, token)).toBe(true);
	expect(await sandbox.askNetwork("example.com", 443, token)).toBe(true);
	expect(a.requested).toHaveBeenCalledTimes(1);
	expect(a.requested.mock.calls[0]?.[0]).toMatchObject({
		kind: "network_access",
		host: "example.com",
		toolCallId: "a1",
	});
	finish();
	const b = session("b");
	const callB = sandbox.attribution.start({ session: b, toolCallId: "b1" });
	expect(await sandbox.askNetwork("example.com", 443, callB.token)).toBe(false);
	callB.finish();
	const c = session("c", "allow_always");
	const callC = sandbox.attribution.start({ session: c, toolCallId: "c1" });
	expect(await sandbox.askNetwork("saved.example", 443, callC.token)).toBe(true);
	expect(settings.get().sandbox.allowedDomains).toEqual(["saved.example"]);
	callC.finish();
	const abort = new AbortController();
	abort.abort();
	sandbox.attribution.start({ session: b, toolCallId: "cancel", signal: abort.signal });
	expect(await sandbox.askNetwork("other.example", 443)).toBe(false);
});

it("matches strict subdomain, IP, and port patterns and identifies private IPs", () => {
	expect(domainMatches("x.example.com", "*.example.com")).toBe(true);
	expect(domainMatches("a.b.example.com", "*.example.com")).toBe(true);
	expect(domainMatches("example.com", "*.example.com")).toBe(false);
	expect(domainMatches("example.com", "example.com:8443", 443)).toBe(false);
	expect(domainMatches("example.com", "example.com:8443", 8443)).toBe(true);
	expect(domainMatches("1.2.3.4", "1.2.3.4:8080", 8080)).toBe(true);
	expect(domainMatches("::1", "[::1]:8080", 8080)).toBe(true);
	expect(validateAllowedDomains(["example.com", "*.sub.example.com:443", "1.2.3.4"])).toBe(true);
	expect(validateAllowedDomains(["*", "*.com", "https://example.com", "example.com/path"])).toBe(false);

	expect(isPrivateOrLoopbackIp("127.0.0.1")).toBe(true);
	expect(isPrivateOrLoopbackIp("10.0.0.1")).toBe(true);
	expect(isPrivateOrLoopbackIp("172.16.5.4")).toBe(true);
	expect(isPrivateOrLoopbackIp("192.168.1.1")).toBe(true);
	expect(isPrivateOrLoopbackIp("169.254.169.254")).toBe(true);
	expect(isPrivateOrLoopbackIp("::1")).toBe(true);
	expect(isPrivateOrLoopbackIp("::ffff:127.0.0.1")).toBe(true);
	expect(isPrivateOrLoopbackIp("fe80::1")).toBe(true);
	expect(isPrivateOrLoopbackIp("93.184.216.34")).toBe(false);
});

it("blocks disallowed hosts and private destinations in SandboxProxy", async () => {
	const seenTokens: Array<string | undefined> = [];
	const proxy = new SandboxProxy(async ({ host, token }) => {
		seenTokens.push(token);
		return host === "127.0.0.1" || host === "allowed.example";
	});
	const port = await proxy.start(process.platform === "linux");
	const dir = proxy.socketDir;
	try {
		const auth = Buffer.from("argon:tok-123").toString("base64");
		const denied = await new Promise<number>((resolve, reject) => {
			const req = http.request(
				{
					host: "127.0.0.1",
					port,
					method: "GET",
					path: "http://blocked.example/",
					headers: { "Proxy-Authorization": `Basic ${auth}` },
				},
				(res) => {
					res.resume();
					resolve(res.statusCode ?? 0);
				},
			);
			req.on("error", reject);
			req.end();
		});
		expect(denied).toBe(403);
		expect(seenTokens).toEqual(["tok-123"]);
		if (process.platform === "linux") {
			if (!dir) throw new Error("Missing proxy socket directory");
			expect(statSync(dir).mode & 0o777).toBe(0o700);
			const status = await new Promise<number | undefined>((resolve, reject) => {
				http
					.get(
						{
							socketPath: join(dir, "proxy.sock"),
							path: "http://blocked.example/",
							headers: { "Proxy-Authorization": `Basic ${auth}` },
						},
						(res) => {
							res.resume();
							resolve(res.statusCode);
						},
					)
					.on("error", reject);
			});
			expect(status).toBe(403);
			expect(seenTokens).toEqual(["tok-123", "tok-123"]);
		}

		// Even if decider allows 127.0.0.1, private-IP guard rejects loopback destination.
		const loopbackBlocked = await new Promise<number>((resolve, reject) => {
			const req = http.request({ host: "127.0.0.1", port, method: "GET", path: "http://127.0.0.1:8080/" }, (res) => {
				res.resume();
				resolve(res.statusCode ?? 0);
			});
			req.on("error", reject);
			req.end();
		});
		expect(loopbackBlocked).toBe(403);
	} finally {
		await proxy.close();
	}
	if (dir) expect(existsSync(dir)).toBe(false);
});

it("classifies runner failures before denial signatures", () => {
	expect(
		classifySandboxOutcome(
			1,
			"bwrap: No permissions to creating new namespace",
			BWRAP_DENIAL_SIGNATURES,
			BWRAP_RUNNER_FAILURE_RULES,
		),
	).toEqual({
		runnerFailure: "bwrap: No permissions to creating new namespace",
		denied: false,
	});
	expect(
		classifySandboxOutcome(
			1,
			"touch: cannot touch 'x': Read-only file system",
			BWRAP_DENIAL_SIGNATURES,
			BWRAP_RUNNER_FAILURE_RULES,
		),
	).toEqual({
		denied: true,
	});
});

describe("macOS Seatbelt integration (opt in outside an enclosing OS sandbox)", () => {
	it.skipIf(process.platform !== "darwin" || process.env.ARGON_SANDBOX_INTEGRATION !== "1")(
		"enforces writes and read-deny and asks for network",
		async () => {
			const f = fixture();
			const settings = new ArgonSettingsStore(f.argon);
			const sandbox = new ArgonSandbox(settings);
			const owner = session("integration");
			writeFileSync(join(f.argon, "secret"), "fixture-secret");
			const operations = sandbox.operations({ session: owner, toolCallId: "integration" });
			async function run(command: string) {
				let output = "";
				const result = await operations.exec(command, f.cwd, {
					onData: (data) => {
						output += data.toString();
					},
					timeout: 15,
				});
				return { ...result, output };
			}
			try {
				expect((await run("touch ./x")).exitCode).toBe(0);
				const denied = await run('touch "$HOME/argon-sbx-test"');
				expect(denied.exitCode).not.toBe(0);
				expect(denied.output).toMatch(/sandboxPermissions|not permitted/i);
				expect((await run(`cat '${join(f.argon, "secret")}'`)).exitCode).not.toBe(0);
				await run("curl -sI --max-time 10 https://example.com");
				expect(owner.requested).toHaveBeenCalledWith(
					expect.objectContaining({ kind: "network_access", host: "example.com" }),
				);

				// read-only mode blocks writes even inside cwd.
				const roOps = sandbox.operations({ session: owner, toolCallId: "ro" }, undefined, "read-only");
				const roRes = await roOps.exec("touch ./ro-blocked", f.cwd, { onData() {}, timeout: 15 });
				expect(roRes.exitCode).not.toBe(0);

				// full-write-keep-read-deny allows writes outside cwd while still blocking readDeny.
				const escOps = sandbox.operations(
					{ session: owner, toolCallId: "esc" },
					undefined,
					"full-write-keep-read-deny",
				);
				const escReadSecret = await escOps.exec(`cat '${join(f.argon, "secret")}'`, f.cwd, {
					onData() {},
					timeout: 15,
				});
				expect(escReadSecret.exitCode).not.toBe(0);
			} finally {
				await sandbox.dispose();
			}
		},
		60_000,
	);
});

it("rejects invalid permission modes as protocol bad_request before touching a session", async () => {
	const { createHandlers } = await import("../src/server.ts");
	const { argon } = fixture();
	const { loadConfig } = await import("../src/config.ts");
	const config = loadConfig({ ARGON_HOME: argon });
	config.environment.sandbox = sandboxSupport("freebsd");
	const handlers = createHandlers({} as Parameters<typeof createHandlers>[0], config, new ChunkedUploads("/unused"));
	await expect(
		handlers["sessions.setPermissionMode"]({ sessionId: "test", mode: "invalid" as never }, {} as never),
	).rejects.toMatchObject({ code: "bad_request" });
	await expect(
		handlers["settings.update"](
			{ argon: { permissions: { defaultMode: "invalid" as never, rules: [] } } },
			{} as never,
		),
	).rejects.toMatchObject({ code: "bad_request" });
});

it("adds live project domain grants to global grants for the attributed session", async () => {
	const { argon, cwd, temp } = fixture();
	const settings = new ArgonSettingsStore(
		argon,
		undefined,
		sandboxSupport("darwin", { seatbelt: () => ({ ok: true }) }),
	);
	const sandbox = new ArgonSandbox(settings);
	await settings.addAllowedDomain("global.example");
	const project = { ...session("project"), cwd };
	const callProject = sandbox.attribution.start({ session: project, toolCallId: "project" });
	await settings.updateProject(cwd, { allowedDomains: ["*.project.example:8443"] });
	expect(await sandbox.askNetwork("global.example", 443, callProject.token)).toBe(true);
	expect(await sandbox.askNetwork("api.project.example", 8443, callProject.token)).toBe(true);
	expect(project.requested).not.toHaveBeenCalled();
	expect(await sandbox.askNetwork("api.project.example", 443, callProject.token)).toBe(false);

	const other = { ...session("other"), cwd: temp };
	const callOther = sandbox.attribution.start({ session: other, toolCallId: "other" });
	const callLatest = sandbox.attribution.start({ session: project, toolCallId: "latest" });
	// Without a token, attribution is ambiguous so project grants are withheld, while global grants still apply.
	expect(await sandbox.askNetwork("api.project.example", 8443)).toBe(false);
	expect(await sandbox.askNetwork("global.example", 443)).toBe(true);
	// With the exact token, project grants still apply deterministically!
	expect(await sandbox.askNetwork("api.project.example", 8443, callLatest.token)).toBe(true);
	callLatest.finish();
	callProject.finish();
	expect(await sandbox.askNetwork("api.project.example", 8443)).toBe(false);
	callOther.finish();

	const afterUnset = sandbox.attribution.start({ session: project, toolCallId: "after-unset" });
	await settings.updateProject(cwd, {}, ["allowedDomains"]);
	expect(await sandbox.askNetwork("api.project.example", 8443, afterUnset.token)).toBe(false);
	expect(await sandbox.askNetwork("global.example", 443, afterUnset.token)).toBe(true);
	afterUnset.finish();
});

it("isolates bwrap networking and mounts the relay socket only in restricted modes", () => {
	const policy = fixture().policy();
	const proxy = { dir: "/tmp/argon-proxy-test", port: 4567, stripElectron: false };
	for (const mode of ["workspace-write", "read-only"] as const) {
		const args = buildBwrapArgs(policy, { mode, proxy });
		expect(args).toContain("--unshare-net");
		const index = args.indexOf(proxy.dir);
		expect(args.slice(index - 1, index + 2)).toEqual(["--bind", proxy.dir, proxy.dir]);
	}
	const full = buildBwrapArgs(policy, { mode: "full-write-keep-read-deny", proxy });
	expect(full).not.toContain("--unshare-net");
	expect(full).not.toContain(proxy.dir);
});

it.runIf(process.platform === "linux" && sandboxSupport().supported)(
	"blocks direct TCP and routes authenticated CONNECT to the Linux approval broker",
	async () => {
		const f = fixture();
		const sandbox = new ArgonSandbox(new ArgonSettingsStore(f.argon));
		const owner = { ...session("linux"), cwd: f.cwd };
		const operations = sandbox.operations({ session: owner, toolCallId: "linux-tcp" });
		const script = `
			const net = require("node:net");
			const direct = net.connect(443, "1.1.1.1");
			direct.once("connect", () => process.exit(42));
			direct.once("error", error => {
				if (error.code !== "ENETUNREACH") throw error;
				const proxy = new URL(process.env.HTTPS_PROXY);
				const auth = Buffer.from(proxy.username + ":" + proxy.password).toString("base64");
				const socket = net.connect(Number(proxy.port), proxy.hostname, () => {
					socket.write("CONNECT example.com:443 HTTP/1.1\\r\\nHost: example.com:443\\r\\nProxy-Authorization: Basic " + auth + "\\r\\n\\r\\n");
				});
				let response = "";
				socket.on("data", data => response += data);
				socket.on("end", () => process.exit(response.startsWith("HTTP/1.1 403") ? 0 : 43));
			});`;
		try {
			let output = "";
			const result = await operations.exec(`node -e '${script}'`, f.cwd, {
				timeout: 8,
				onData: (data) => {
					output += data.toString();
				},
			});
			expect(result.exitCode, output).toBe(0);
			expect(owner.requested).toHaveBeenCalledWith(
				expect.objectContaining({ kind: "network_access", host: "example.com", port: 443, toolCallId: "linux-tcp" }),
			);
		} finally {
			await sandbox.dispose();
		}
	},
	12000,
);

it.skipIf(process.platform === "win32")("reports an unreachable relay socket before starting the command", () => {
	const f = fixture();
	const wrapped = wrapBwrap([process.execPath, "-e", "console.log('unexpected launch')"], f.policy(), {
		proxy: { dir: f.temp, port: 45678, stripElectron: true },
	});
	const result = spawnSync(process.execPath, wrapped.argv.slice(wrapped.argv.indexOf("--") + 2), {
		encoding: "utf8",
		timeout: 3000,
	});
	expect(result.stdout).toBe("");
	expect(result.status).toBe(125);
	expect(
		classifySandboxOutcome(result.status, result.stderr, wrapped.denialSignatures, wrapped.runnerFailureRules)
			.runnerFailure,
	).toContain("Argon sandbox relay failed:");
});

it("keeps Argon's tool bin readable but not writable inside the denied Argon home", () => {
	const f = fixture();
	const bin = join(f.argon, "agent", "bin");
	mkdirSync(bin, { recursive: true });
	const policy = f.policy();
	expect(policy.canRead(join(bin, "rg"))).toBe(true);
	expect(policy.canRead(join(f.argon, "agent", "auth.json"))).toBe(false);
	expect(policy.canRead(f.argon, true)).toBe(false);
	expect(policy.canWrite(join(bin, "rg"))).toBe(false);
	for (const mode of ["workspace-write", "read-only", "full-write-keep-read-deny"] as const) {
		const profile = buildSeatbeltProfile(policy, { mode });
		const allow = `(allow file-read* (subpath "${bin}"))`;
		expect(profile.indexOf(allow)).toBeGreaterThan(profile.lastIndexOf(`(subpath "${f.argon}")`));
		expect(profile).not.toMatch(new RegExp(`allow file-write\\*[^)]*${bin}`));
		const args = buildBwrapArgs(policy, { mode });
		const mask = args.indexOf(f.argon);
		const bind = args.findIndex((arg, i) => arg === "--ro-bind" && args[i + 1] === bin);
		const remount = args.findIndex((arg, i) => arg === "--remount-ro" && args[i + 1] === f.argon);
		expect(mask).toBeGreaterThan(-1);
		expect(bind).toBeGreaterThan(mask);
		expect(remount).toBeGreaterThan(bind);
	}
});

const seatbeltRuns =
	process.platform === "darwin" &&
	spawnSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]).status === 0;
it.runIf(seatbeltRuns || (process.platform === "linux" && sandboxSupport().supported))(
	"runs tools from Argon's bin while the rest of the Argon home stays unreadable",
	async () => {
		const f = fixture();
		const bin = join(f.argon, "agent", "bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "argon-tool"), "#!/bin/sh\necho tool-ok\n", { mode: 0o755 });
		writeFileSync(join(f.argon, "agent", "auth.json"), "fixture-secret");
		const sandbox = new ArgonSandbox(new ArgonSettingsStore(f.argon));
		const operations = sandbox.operations({ session: { ...session("bin"), cwd: f.cwd }, toolCallId: "bin" });
		const run = async (command: string) => {
			let output = "";
			const { exitCode } = await operations.exec(command, f.cwd, {
				onData: (data) => {
					output += data.toString();
				},
				timeout: 15,
			});
			return { exitCode, output };
		};
		try {
			expect(await run(`PATH="$PATH:${bin}" argon-tool`)).toMatchObject({ exitCode: 0, output: "tool-ok\n" });
			const secret = await run(`cat '${join(f.argon, "agent", "auth.json")}'`);
			expect(secret.exitCode).not.toBe(0);
			expect(secret.output).not.toContain("fixture-secret");
			expect((await run(`touch '${join(bin, "planted")}'`)).exitCode).not.toBe(0);
			expect(existsSync(join(bin, "planted"))).toBe(false);
		} finally {
			await sandbox.dispose();
		}
	},
	30_000,
);
