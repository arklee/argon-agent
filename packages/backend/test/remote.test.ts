import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PROTOCOL_VERSION } from "@argon/shared";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { loadConfig } from "../src/config.ts";
import type { SessionRegistry } from "../src/registry.ts";
import { bridgeExitReason, type GatewayOptions, startGateway, TargetError } from "../src/remote/gateway.ts";
import { defaultSocketPath } from "../src/remote/paths.ts";
import { startServer } from "../src/server.ts";

const unix = describe.skipIf(process.platform === "win32");
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function directory() {
	const dir = await mkdtemp(join(tmpdir(), "ar-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}
const main = resolve(import.meta.dirname, "../src/main.ts");
const bridgeArgs = (socket: string) => ["--import", "tsx", main, "bridge", "--socket", socket];
const message = (ws: WebSocket): Promise<string> =>
	new Promise((resolve) => ws.once("message", (data) => resolve(data.toString())));
async function open(url: string, options: WebSocket.ClientOptions = {}) {
	const ws = new WebSocket(url, options);
	cleanups.push(async () => ws.terminate());
	await once(ws, "open");
	return ws;
}

unix("remote paths and socket backend", () => {
	it("hashes real home deterministically, selects owned absolute XDG and enforces byte length", async () => {
		const home = await directory();
		const uid = process.getuid!();
		const hash = createHash("sha256")
			.update(await realpath(home))
			.digest("hex")
			.slice(0, 16);
		expect(defaultSocketPath(home, uid, {})).toBe(join(tmpdir(), `argon-${uid}`, `${hash}.sock`));
		expect(defaultSocketPath(home, uid, { XDG_RUNTIME_DIR: home })).toBe(join(home, "argon", `${hash}.sock`));
		for (const runtime of ["relative", join(home, "missing")])
			expect(defaultSocketPath(home, uid, { XDG_RUNTIME_DIR: runtime })).toBe(defaultSocketPath(home, uid, {}));
		expect(defaultSocketPath(home, uid + 1, { XDG_RUNTIME_DIR: home })).toBe(defaultSocketPath(home, uid + 1, {}));
		await symlink(home, join(home, "alias"));
		expect(defaultSocketPath(join(home, "alias"), uid, {})).toBe(defaultSocketPath(home, uid, {}));
		const long = join(home, "界".repeat(30));
		await mkdir(long);
		expect(() => defaultSocketPath(home, uid, { XDG_RUNTIME_DIR: long })).toThrow("100 bytes");
	});

	it("creates private socket, authenticates without trusted Host/Origin, refuses live duplicate", async () => {
		const home = await directory();
		const path = join(home, "private", "backend.sock");
		const config = loadConfig({ ARGON_HOME: home, ARGON_SOCKET: path, ARGON_TOKEN: "secret" });
		const registry = { onGlobalEvent: () => () => {} } as unknown as SessionRegistry;

		const server = await startServer(registry, config);
		cleanups.push(() => server.close());
		expect(server.url).toBe(`unix:${path}`);
		expect((await lstat(path)).mode & 0o777).toBe(0o600);
		expect((await lstat(join(home, "private"))).mode & 0o777).toBe(0o700);
		await expect(startServer(registry, config)).rejects.toThrow("another backend is listening");
		for (const token of ["secret", "wrong"]) {
			const ws = await open("ws://untrusted/", { createConnection: () => connect(path) });
			const frame = message(ws);
			ws.send(JSON.stringify({ kind: "hello", token, protocolVersion: PROTOCOL_VERSION, clientName: "test" }));
			expect(JSON.parse(await frame).kind).toBe(token === "secret" ? "welcome" : "fatal");
			ws.terminate();
		}
	});
	it("replaces a stale socket and removes its socket on close", async () => {
		const home = await directory();
		const path = join(home, "s");
		const stale = createServer();
		stale.listen(`${path}.old`);
		await once(stale, "listening");
		await rename(`${path}.old`, path);
		await new Promise<void>((resolve) => stale.close(() => resolve()));
		const config = loadConfig({ ARGON_HOME: home, ARGON_SOCKET: path });
		const server = await startServer({} as SessionRegistry, config);
		await server.close();
		await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
	});
	it("rejects unsafe parent permissions and symlinks", async () => {
		const home = await directory();
		const parent = join(home, "private");
		await mkdir(parent);
		await chmod(parent, 0o755);
		const registry = {} as SessionRegistry;
		const config = loadConfig({ ARGON_HOME: home, ARGON_SOCKET: join(parent, "s") });
		await expect(startServer(registry, config)).rejects.toThrow("mode 0700");
		await chmod(parent, 0o700);
		await symlink(parent, join(home, "alias"));
		await expect(startServer(registry, { ...config, socketPath: join(home, "alias", "s") })).rejects.toThrow(
			"real directory",
		);
	});
});

unix("bridge", () => {
	it("round trips all byte values and 5 MiB of random bytes", async () => {
		const path = join(await directory(), "s");
		const server = createServer((socket) => socket.pipe(socket));
		server.listen(path);
		await once(server, "listening");
		cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const child = spawn(process.execPath, bridgeArgs(path));
		cleanups.push(async () => {
			if (child.exitCode === null) {
				const closed = once(child, "close");
				child.kill("SIGKILL");
				await closed;
			}
		});
		const chunks: Buffer[] = [];
		const payload = Buffer.concat([
			Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
			randomBytes(5 * 1024 * 1024),
		]);
		let received = 0;
		const complete = new Promise<void>((resolve) =>
			child.stdout.on("data", (data: Buffer) => {
				chunks.push(data);
				received += data.length;
				if (received === payload.length) resolve();
			}),
		);
		child.stdin.write(payload);
		await complete;
		expect(Buffer.concat(chunks).equals(payload)).toBe(true);
		const exit = once(child, "exit");
		child.stdin.end();
		expect((await exit)[0]).toBe(0);
	});
	it("reports unreachable as one JSON stderr line and rejects invalid args", async () => {
		for (const badArgs of [false, true]) {
			const child = spawn(
				process.execPath,
				badArgs ? ["--import", "tsx", main, "bridge", "--bad"] : bridgeArgs(join(await directory(), "missing")),
			);
			let stderr = "";
			let stdout = "";
			child.stderr.on("data", (data) => {
				stderr += data;
			});
			child.stdout.on("data", (data) => {
				stdout += data;
			});
			const [code] = await once(child, "close");
			expect(code).toBe(badArgs ? 2 : 3);
			expect(stdout).toBe("");
			if (!badArgs) {
				expect(stderr.trim().split("\n")).toHaveLength(1);
				expect(JSON.parse(stderr)).toMatchObject({ ok: false, code: "unreachable" });
			}
		}
	});
});

async function fixture(
	heartbeat = { intervalMs: 100, timeoutMs: 1500 },
	inspectWelcome?: GatewayOptions["inspectWelcome"],
	welcomeFirst = false,
) {
	const dir = await directory();
	const path = join(dir, "s");
	const pidPath = join(dir, "pid");
	const server = httpServer();
	const wss = new WebSocketServer({ server, perMessageDeflate: { threshold: 1024 } });
	wss.on("error", () => {}); // Let the HTTP listen promise report bind failures directly.
	const received: string[] = [];
	wss.on("connection", (ws) =>
		ws.on("message", (data) => {
			received.push(data.toString());
			if (welcomeFirst && received.length === 1) {
				ws.send(JSON.stringify({ kind: "welcome", protocolVersion: 3, environment: { id: "remote" } }));
				ws.send("after-welcome");
			} else ws.send(data.toString());
		}),
	);
	server.listen(path);
	await once(server, "listening");
	cleanups.push(async () => {
		for (const client of wss.clients) client.terminate();
		wss.close();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	// Record the real bridge PID without adding process-discovery assumptions to the gateway.
	const wrapper = join(dir, "bridge.mjs");
	await writeFile(
		wrapper,
		`import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); process.argv = ['node', ${JSON.stringify(main)}, 'bridge', '--socket', ${JSON.stringify(path)}]; await import(${JSON.stringify(main)});`,
	);
	let resolutions = 0;
	const gateway = await startGateway({
		allowedOrigins: ["argon://app"],
		heartbeat,
		inspectWelcome,
		async resolveTarget() {
			resolutions++;
			return {
				spawn: { command: process.execPath, args: ["--import", "tsx", wrapper] },
				token: async () => "remote-secret",
			};
		},
	});
	cleanups.push(() => gateway.close());
	async function renderer() {
		const ws = await open(gateway.url("test"), { origin: "argon://app" });
		const reply = message(ws);
		ws.send(JSON.stringify({ kind: "hello", token: gateway.token, protocolVersion: 3 }));
		expect(JSON.parse(await reply).token).toBe("remote-secret");
		return ws;
	}
	return {
		gateway,
		renderer,
		received,
		pid: async () => Number(await readFile(pidPath, "utf8")),
		resolutions: () => resolutions,
	};
}

unix("gateway", () => {
	it.each([false, true])("preserves slow resolver errors (fatal=%s), limits UTF-8 close reason", async (fatal) => {
		const reason = "身份".repeat(100);
		const gateway = await startGateway({
			allowedOrigins: ["argon://app"],
			async resolveTarget() {
				await new Promise((resolve) => setTimeout(resolve, 30));
				throw new TargetError(reason, "identity_changed", fatal);
			},
		});
		cleanups.push(() => gateway.close());
		const ws = await open(gateway.url("test"), { origin: "argon://app" });
		const frames: string[] = [];
		ws.on("message", (data) => frames.push(data.toString()));
		const closed = once(ws, "close");
		ws.send(JSON.stringify({ kind: "hello", token: gateway.token }));
		const [code, message] = await closed;
		expect(code).toBe(4002);
		expect(Buffer.byteLength(message)).toBeLessThanOrEqual(120);
		expect(message.toString()).not.toContain("�");
		expect(message.toString()).toMatch(/^身份/);
		expect(frames).toHaveLength(fatal ? 1 : 0);
		if (fatal) expect(JSON.parse(frames[0]!)).toMatchObject({ kind: "fatal", error: { code: "remote_unavailable" } });
	});
	it.each([false, true])("inspects only the first welcome and holds later frames (reject=%s)", async (reject) => {
		let calls = 0;
		const f = await fixture(
			undefined,
			async (_id, welcome) => {
				calls++;
				expect(welcome.environment.id).toBe("remote");
				await new Promise((resolve) => setTimeout(resolve, 40));
				return reject ? new TargetError("identity changed", "identity_changed", true) : undefined;
			},
			true,
		);
		const ws = await open(f.gateway.url("test"), { origin: "argon://app" });
		const frames: string[] = [];
		ws.on("message", (data) => frames.push(data.toString()));
		ws.send(JSON.stringify({ kind: "hello", token: f.gateway.token }));
		await expect.poll(() => frames.length).toBe(reject ? 1 : 2);
		expect(JSON.parse(frames[0]!).kind).toBe(reject ? "fatal" : "welcome");
		if (reject) expect(JSON.parse(frames[0]!).error.code).toBe("remote_unavailable");
		else {
			expect(frames[1]).toBe("after-welcome");
			const response = message(ws);
			ws.send('{"kind":"welcome","environment":{"id":"ignored"}}');
			expect(await response).toContain("ignored");
		}
		expect(calls).toBe(1);
	});

	it("rejects Host, Origin, path and token before resolving or spawning", async () => {
		const f = await fixture();
		for (const options of [{}, { origin: "null" }, { origin: "argon://app", headers: { Host: "evil.example" } }]) {
			const ws = new WebSocket(f.gateway.url("test"), options);
			await expect(once(ws, "open")).rejects.toThrow("403");
		}
		const wrongPath = new WebSocket(`ws://127.0.0.1:${f.gateway.port}/other`, { origin: "argon://app" });
		await expect(once(wrongPath, "open")).rejects.toThrow("403");
		const ws = await open(f.gateway.url("test"), { origin: "argon://app" });
		const response = message(ws);
		const closed = once(ws, "close");
		ws.send(JSON.stringify({ kind: "hello", token: "wrong" }));
		expect(JSON.parse(await response).error.code).toBe("unauthorized");
		expect((await closed)[0]).toBe(4401);
		expect(f.resolutions()).toBe(0);
	});
	it("rewrites only hello token, answers ping locally, relays 8 MiB and kills child on renderer close", async () => {
		const f = await fixture();
		const ws = await f.renderer();
		const pong = message(ws);
		ws.send('{"kind":"ping","nonce":"n"}');
		expect(JSON.parse(await pong)).toEqual({ kind: "pong", nonce: "n" });
		expect(f.received).toHaveLength(1);
		const text = JSON.stringify({ kind: "request", data: randomBytes(6 * 1024 * 1024).toString("base64") });
		const echo = message(ws);
		ws.send(text);
		expect(await echo).toBe(text);
		// Burst of many compressible >16 KiB frames exercises async perMessageDeflate pause/resume on bridge stdio.
		const burst = Array.from({ length: 24 }, (_, index) =>
			JSON.stringify({
				kind: "session_event",
				index,
				text: `line-${index}-${"compressible-code-diff-content-".repeat(2400)}`,
			}),
		);
		const burstReplies: string[] = [];
		const allReceived = new Promise<void>((resolve, reject) => {
			const onMessage = (data: WebSocket.RawData) => {
				burstReplies.push(data.toString());
				if (burstReplies.length === burst.length) {
					ws.off("message", onMessage);
					ws.off("close", onClose);
					resolve();
				}
			};
			const onClose = (code: number, reason: Buffer) =>
				reject(new Error(`unexpected close ${code}: ${reason.toString()}`));
			ws.on("message", onMessage);
			ws.once("close", onClose);
		});
		for (const item of burst) ws.send(item);
		await allReceived;
		expect(burstReplies).toEqual(burst);
		const pid = await f.pid();
		ws.close();
		await once(ws, "close");
		await expect
			.poll(() => {
				try {
					process.kill(pid, 0);
					return false;
				} catch {
					return true;
				}
			})
			.toBe(true);
	});
	it("closes renderer with 4002 when child exits", async () => {
		const f = await fixture();
		const ws = await f.renderer();
		const closed = once(ws, "close");
		process.kill(await f.pid(), "SIGKILL");
		expect((await closed)[0]).toBe(4002);
	});
	it("closes renderer with 4001 when bridge stops sending", { timeout: 15_000 }, async () => {
		// The gateway restarts the timeout after its own timer stalls for more than two intervals (sleep/resume).
		// With a 30 ms interval, a busy CI runner stalls often enough that the timeout never fires.
		const f = await fixture({ intervalMs: 150, timeoutMs: 600 });
		const ws = await f.renderer();
		const pid = await f.pid();
		const closed = once(ws, "close");
		process.kill(pid, "SIGSTOP");
		try {
			expect((await closed)[0]).toBe(4001);
		} finally {
			try {
				process.kill(pid, "SIGCONT");
			} catch {}
		}
	});
});

describe("bridgeExitReason", () => {
	it("uses the bridge's JSON report and stays generic otherwise", () => {
		const report = Buffer.from('ssh noise\n{"ok":false,"code":"unreachable","message":"connect ENOENT /tmp/x.sock"}\n');
		expect(bridgeExitReason(3, report)).toBe("unreachable: connect ENOENT /tmp/x.sock");
		expect(bridgeExitReason(255, Buffer.from("Permission denied (publickey).\n"))).toBe("bridge exited (255)");
		expect(bridgeExitReason(0, Buffer.alloc(0))).toBe("remote ended");
		expect(
			Buffer.byteLength(bridgeExitReason(3, Buffer.from(`{"ok":false,"code":"x","message":"${"长".repeat(100)}"}`))),
		).toBeLessThanOrEqual(120);
	});
});
