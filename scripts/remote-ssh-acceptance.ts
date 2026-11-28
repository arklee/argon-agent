/** Docker SSH acceptance. Run outside the sandbox. --controlmaster runs the destructive mux prototype only. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { WebSocketAgentClient } from "@argon/shared";
import WebSocket from "ws";
import { startGateway } from "../packages/backend/src/remote/gateway.ts";
import { PROTOCOL_VERSION, type ServerFrame } from "../packages/shared/src/protocol.ts";

const config = join(homedir(), ".argon-testbed/ssh_config");
const host = "argon-testbed";
const container = "argon-ssh-testbed";
const root = new URL("../", import.meta.url);
const base = [
	"-F",
	config,
	"-T",
	"-oBatchMode=yes",
	"-oClearAllForwardings=yes",
	"-oConnectTimeout=15",
	"-oServerAliveInterval=15",
	"-oServerAliveCountMax=3",
	"-oForwardAgent=no",
	"-oPermitLocalCommand=no",
];
const direct = [...base, "-oControlMaster=no", "-oControlPath=none"];
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
let failed = 0;
async function step(name: string, action: () => Promise<string | undefined>) {
	const start = performance.now();
	try {
		const detail = await action();
		console.log(`PASS ${name} (${Math.round(performance.now() - start)} ms)${detail ? `: ${detail}` : ""}`);
		return true;
	} catch (error) {
		failed++;
		console.error(
			`FAIL ${name} (${Math.round(performance.now() - start)} ms): ${error instanceof Error ? error.message : error}`,
		);
		return false;
	}
}
async function run(command: string, args: string[], input?: string | Buffer, timeout = 120_000) {
	const started = performance.now();
	const child = spawn(command, args, { cwd: root, stdio: "pipe" });
	let stdout = "",
		stderr = "",
		timedOut = false;
	child.stdout.on("data", (b) => {
		stdout += b;
	});
	child.stderr.on("data", (b) => {
		stderr += b;
	});
	child.stdin.on("error", () => {}); // An expected nonzero bootstrap can close stdin early.
	const timer = setTimeout(() => {
		timedOut = true;
		child.kill("SIGKILL");
	}, timeout);
	try {
		const closed = once(child, "close");
		child.stdin.end(input);
		const [code, signal] = await closed;
		return {
			code: code as number | null,
			signal,
			stdout,
			stderr,
			timedOut,
			ms: Math.round(performance.now() - started),
		};
	} finally {
		clearTimeout(timer);
	}
}
type Result = Awaited<ReturnType<typeof run>>;
function checked(r: Result, code = 0) {
	assert.equal(r.timedOut, false, "local command deadline exceeded");
	assert.equal(r.code, code, `exit ${r.code}, expected ${code}: ${r.stderr.trim()}`);
	return r.stdout.trim();
}
const ssh = (command: string, input?: string | Buffer, options = direct, timeout?: number) =>
	run("ssh", [...options, host, command], input, timeout);
async function cli(command: string, options = direct) {
	const result = JSON.parse(checked(await ssh(`.argon/current/bin/argon ${command}`, undefined, options)));
	assert.equal(result.ok, true);
	return result;
}
async function stop() {
	await cli("stop");
	assert.equal((await cli("wait-stopped --timeout 30")).stopped, true);
}
async function deploy() {
	checked(await run("node", ["scripts/remote-dev-deploy.mjs", host, "-F", config], undefined, 20 * 60_000));
	assert.equal((await cli("version")).version, "dev");
}
async function bridge(token: string, options = direct) {
	const child = spawn("ssh", [...options, host, ".argon/current/bin/argon bridge"], { stdio: "pipe" });
	let stderr = "";
	child.stderr.on("data", (b) => {
		stderr += b;
	});
	const closed = once(child, "close").then(([code, signal]) => ({ code, signal, stderr }));
	const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
	const ws = new WebSocket("ws://argon-remote/", {
		createConnection: () => stream as Socket,
		handshakeTimeout: 15_000,
		perMessageDeflate: { threshold: 1024 },
		maxPayload: 64 * 1024 * 1024,
	});
	const frames: ServerFrame[] = [];
	let failure: Error | undefined;
	ws.on("error", (error) => {
		failure = error;
	});
	ws.on("message", (data) => {
		frames.push(JSON.parse(data.toString()));
	});
	async function receive(predicate: (frame: ServerFrame) => boolean, timeout = 120_000) {
		const until = Date.now() + timeout;
		while (Date.now() < until) {
			const index = frames.findIndex(predicate);
			if (index >= 0) return frames.splice(index, 1)[0]!;
			if (failure) throw failure;
			assert.notEqual(ws.readyState, WebSocket.CLOSED, `Bridge closed: ${stderr.trim()}`);
			await delay(20);
		}
		throw new Error("Bridge response timed out");
	}
	async function close() {
		ws.terminate();
		child.kill();
		await Promise.race([closed, delay(2000)]);
		if (child.exitCode === null) child.kill("SIGKILL");
	}
	try {
		await once(ws, "open");
		ws.send(JSON.stringify({ kind: "hello", token, protocolVersion: PROTOCOL_VERSION, clientName: "ssh-acceptance" }));
		const hello = await receive((f) => f.kind === "welcome" || f.kind === "fatal");
		return {
			ws,
			child,
			closed,
			hello,
			close,
			async request(method: string, params: unknown) {
				const id = randomUUID();
				ws.send(JSON.stringify({ kind: "request", id, method, params }));
				const response = await receive((f) => f.kind === "response" && f.id === id);
				assert.equal(response.kind, "response");
				if (response.kind !== "response" || !response.ok) throw new Error(JSON.stringify(response));
				return response.result;
			},
		};
	} catch (error) {
		await close();
		throw error;
	}
}

async function acceptance(temp: string) {
	await step("1 concurrent cold start", async () => {
		await stop();
		const starts = await Promise.all(Array.from({ length: 5 }, () => ssh(".argon/current/bin/argon start")));
		const results = starts.map((result) => {
			const report = JSON.parse(checked(result));
			assert.equal(report.ok, true);
			assert.ok(Number.isInteger(report.pid) && report.pid > 0);
			assert.equal(typeof report.token, "string");
			assert.ok(report.token.length > 0);
			return report;
		});
		assert.equal(new Set(results.map((r) => r.pid)).size, 1);
		assert.equal(new Set(results.map((r) => r.token)).size, 1);
		const status = await cli("status");
		assert.equal(status.running, true);
		assert.equal(status.reachable, true);
		assert.equal(status.pid, results[0].pid);
		return `5 successful connections; one pid=${status.pid}, one token (redacted)`;
	});
	await step("2 token through SSH bridge", async () => {
		const service = await cli("start");
		for (const wrong of [true, false]) {
			const b = await bridge(wrong ? "deliberately-wrong-token" : service.token);
			try {
				assert.equal(b.hello.kind, wrong ? "fatal" : "welcome");
				if (wrong) {
					assert.equal(b.hello.kind === "fatal" && b.hello.error.code, "unauthorized");
				}
			} finally {
				await b.close();
			}
		}
		return "wrong token unauthorized; correct token welcome";
	});
	await step("3 stop timeout and restart", async () => {
		const before = await cli("start");
		checked(await ssh(`kill -STOP ${Number(before.pid)}`));
		try {
			await cli("stop");
			const timeout = await ssh(".argon/current/bin/argon wait-stopped --timeout 3");
			checked(timeout, 6);
			assert.equal(JSON.parse(timeout.stdout).code, "timeout");
			assert.equal((await cli("status")).running, true);
		} finally {
			checked(await ssh(`kill -CONT ${Number(before.pid)}`));
		}
		await stop();
		assert.equal((await cli("status")).running, false);
		const after = await cli("start");
		assert.notEqual(after.pid, before.pid);
		return `exit=6 while stopped; restarted ${before.pid} -> ${after.pid}`;
	});
	let bytes: Buffer, version: string, file: string;
	const built = await step("4a build matching real package", async () => {
		const probe = checked(
			await ssh("sh -s", await readFile(new URL("packages/backend/src/remote/install/probe.sh", root), "utf8")),
		);
		assert.match(probe, /^os=linux$/m);
		assert.match(probe, /^missing=$/m);
		const arch = /^arch=(arm64|x64)$/m.exec(probe)?.[1];
		assert.ok(arch, "Unsupported container architecture");
		checked(await run("npm", ["run", "runtime:build", "--", "--arch", arch, "--out", temp], undefined, 30 * 60_000));
		file = (await readdir(temp)).find((f) => /^argon-runtime-.*\.tar\.gz$/.test(f))!;
		assert.ok(file);
		version = /^argon-runtime-(.+)-linux-(?:arm64|x64)\.tar\.gz$/.exec(file)![1]!;
		bytes = await readFile(join(temp, file));
		return `${file}, ${bytes.length} bytes; local trusted build (no manifest needed)`;
	});
	if (built) {
		const bootstrapScript = await readFile(new URL("packages/backend/src/remote/install/bootstrap.sh", root), "utf8");
		const bootstrap = () =>
			ssh(
				["sh", "-s", "--", version, file, sha(bytes), String(bytes.length)].map(quote).join(" "),
				bootstrapScript,
				direct,
				600_000,
			);
		async function stage(payload = bytes) {
			const part = `.argon/staging/${file}.part`;
			// Clear only this test artifact, then deliberately exercise a partial upload and resume.
			checked(await ssh(`umask 077; mkdir -p .argon/staging; rm -f ${quote(part)}`));
			const prefix = Math.min(65536, payload.length);
			checked(await ssh(`cat >> ${quote(part)}`, payload.subarray(0, prefix)));
			const offset = Number(checked(await ssh(`wc -c < ${quote(part)}`)));
			assert.equal(offset, prefix);
			checked(await ssh(`cat >> ${quote(part)}`, payload.subarray(offset), direct, 30 * 60_000));
		}
		await step("4b fresh two-stage install", async () => {
			// Never delete an existing release: preserve it under a test-owned backup until final restoration.
			const existing = await ssh(`test -e .argon/releases/${quote(version)}`);
			if (existing.code === 0) {
				checked(
					await ssh(
						`test ! -e .argon/${quote(`ssh-acceptance-backup-${version}`)} && mv .argon/releases/${quote(version)} .argon/${quote(`ssh-acceptance-backup-${version}`)}`,
					),
				);
				backupVersion = version;
			} else checked(existing, 1);
			await stage();
			const report = JSON.parse(checked(await bootstrap()));
			assert.equal(report.reused, false);
			assert.equal(report.activated, true);
			assert.equal(checked(await ssh("readlink .argon/current")), `releases/${version}`);
			assert.equal((await cli("version")).version, version);
			return `current=releases/${version}`;
		});
		await step("4c corrupt archive preserves service", async () => {
			const before = await cli("start");
			const current = checked(await ssh("readlink .argon/current"));
			const corrupt = Buffer.from(bytes);
			corrupt[10] = corrupt[10]! ^ 0xff;
			await stage(corrupt);
			checked(await bootstrap(), 7);
			assert.equal(checked(await ssh("readlink .argon/current")), current);
			const after = await cli("start");
			assert.equal(after.pid, before.pid);
			assert.ok(after.token === before.token, "Service token changed unexpectedly (values redacted)");
			return "exit=7; current, pid and token unchanged";
		});
		await step("4d concurrent bootstrap", async () => {
			await stage();
			const results = await Promise.all([bootstrap(), bootstrap()]);
			assert.deepEqual(results.map((r) => r.code).sort(), [0, 5]);
			assert.equal((await cli("version")).version, version);
			assert.equal(checked(await ssh(`cat .argon/releases/${quote(version)}/.sha256`)), sha(bytes));
			return "exits 0/5; release version and digest valid";
		});
		await step("4e reinstall reused", async () => {
			await stage();
			assert.equal(JSON.parse(checked(await bootstrap())).reused, true);
			return "reused=true";
		});
	} else console.log("SKIP 4b–4e (0 ms): package build failed");
	await slowLink();
}

async function slowLink() {
	await step("5 slow link 4 MiB chunked upload through gateway", async () => {
		const token = (await cli("start")).token;
		checked(await run("node", ["scripts/ssh-testbed.mjs", "throttle", "256"]));
		let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
		let client: WebSocketAgentClient | undefined;
		let uploadId: string | undefined;
		let uploadedPath: string | undefined;
		const lost: string[] = [];
		try {
			// Calibrate the incoming direction independently of the application protocol.
			const probe = await ssh("cat > /dev/null", randomBytes(256 * 1024));
			checked(probe);
			assert.ok(probe.ms >= 6000, `Ingress throttle ineffective: 256 KiB in ${probe.ms} ms`);
			gateway = await startGateway({
				allowedOrigins: ["http://ssh-acceptance.local"],
				async resolveTarget(id) {
					return id === "testbed"
						? {
								spawn: { command: "ssh", args: [...direct, host, ".argon/current/bin/argon bridge"] },
								token: async () => token,
							}
						: undefined;
				},
			});
			gateway.onLinkState((state) => {
				if (state.state === "lost") lost.push(state.reason);
			});
			class OriginWebSocket extends WebSocket {
				constructor(url: string | URL) {
					super(url, { origin: "http://ssh-acceptance.local" });
				}
			}
			client = new WebSocketAgentClient({
				url: gateway.url("testbed"),
				token: gateway.token,
				clientName: "ssh-acceptance",
				WebSocketImpl: OriginWebSocket as unknown as typeof globalThis.WebSocket,
			});
			const deadline = Date.now() + 30000;
			while (client.connection.status !== "connected") {
				assert.ok(Date.now() < deadline, "Gateway connection timed out");
				assert.equal(lost.length, 0, lost.join("; "));
				await delay(20);
			}
			const data = randomBytes(4 * 1024 * 1024);
			const begin = await client.request("files.uploadBegin", {
				name: `ssh-smoke-${randomUUID()}.bin`,
				size: data.length,
			});
			uploadId = begin.uploadId;
			assert.ok(begin.chunkSize > 0);
			const started = performance.now();
			for (let offset = 0; offset < data.length; offset += begin.chunkSize) {
				assert.ok(performance.now() - started < 360000, "Upload exceeded six-minute deadline");
				const chunk = data.subarray(offset, offset + begin.chunkSize);
				const result = await client.request(
					"files.uploadChunk",
					{ uploadId, offset, data: chunk.toString("base64") },
					{ timeoutMs: 120000 },
				);
				assert.equal(result.received, offset + chunk.length);
			}
			const elapsed = performance.now() - started;
			assert.ok(elapsed >= 100000, `Upload was not throttled: 4 MiB in ${Math.round(elapsed)} ms`);
			const result = await client.request("files.uploadCommit", { uploadId, sha256: sha(data) });
			uploadedPath = result.path;
			uploadId = undefined;
			assert.equal(checked(await ssh(`sha256sum ${quote(result.path)}`)).split(/\s/)[0], sha(data));
			assert.equal(lost.length, 0, `Gateway disconnected: ${lost.join("; ")}`);
			assert.equal(client.connection.status, "connected");
			return `ingress probe ${probe.ms} ms; 4194304 bytes in ${Math.round(elapsed)} ms; SHA-256 verified; production gateway heartbeat stayed connected`;
		} finally {
			checked(await run("node", ["scripts/ssh-testbed.mjs", "throttle", "off"]));
			if (uploadId) await client?.request("files.uploadAbort", { uploadId }, { timeoutMs: 5000 }).catch(() => {});
			if (uploadedPath) checked(await ssh(`rm -f -- ${quote(uploadedPath)}`));
			client?.close();
			await gateway?.close();
		}
	});
}

async function controlMaster(temp: string) {
	// A fresh private socket per experiment; never reuse or terminate the user's masters.
	const mux = (id: string) => [
		...base,
		"-oControlMaster=auto",
		`-oControlPath=${temp}/${id}-%C`,
		"-oControlPersist=60",
	];
	async function establish(options: string[]) {
		checked(await run("ssh", [...options, "-MNf", host]));
		const check = await run("ssh", [...options, "-O", "check", host]);
		checked(check);
		const pid = /pid=(\d+)/.exec(check.stderr)?.[1];
		assert.ok(pid, `Missing master pid: ${check.stderr}`);
		return Number(pid);
	}
	await step("CM a cold SSH vs established master (same running service)", async () => {
		await cli("start");
		const options = mux("timing");
		try {
			await establish(options);
			const cold: number[] = [],
				warm: number[] = [];
			for (let i = 0; i < 5; i++) {
				for (const [args, times] of [
					[direct, cold],
					[options, warm],
				] as const) {
					const result = await ssh(".argon/current/bin/argon start", undefined, args);
					assert.equal(JSON.parse(checked(result)).ok, true);
					times.push(result.ms);
				}
			}
			return `cold ms=[${cold}], mux ms=[${warm}] (cold means fresh SSH, not service startup)`;
		} finally {
			await run("ssh", [...options, "-O", "exit", host]);
		}
	});
	for (const action of ["exit", "stop", "kill"] as const) {
		await step(`CM b master ${action}`, async () => {
			const options = mux(action);
			const pid = await establish(options);
			const before = await cli("start");
			let b: Awaited<ReturnType<typeof bridge>> | undefined;
			try {
				b = await bridge(before.token, options);
				assert.equal(b.hello.kind, "welcome");
				const started = performance.now();
				const ended = b.closed.then((result) => ({ ...result, ms: Math.round(performance.now() - started) }));
				if (action === "kill") process.kill(pid, "SIGKILL");
				else checked(await run("ssh", [...options, "-O", action, host]));
				const outcome = await Promise.race([ended, delay(5000).then(() => null)]);
				if (!outcome) {
					await b.request("fs.listDir", { path: "/tmp" });
				}
				const status = await cli("status");
				assert.equal(status.running, true);
				assert.equal(status.pid, before.pid);
				return `${outcome ? `bridge exited in ${outcome.ms} ms, code=${outcome.code}, signal=${outcome.signal}, stderr=${JSON.stringify(outcome.stderr.trim())}` : "bridge alive after 5000 ms; RPC passed"}; service pid=${status.pid} survived`;
			} finally {
				await b?.close();
				await run("ssh", [...options, "-O", "exit", host]);
				// stop removes the control listener but leaves active sessions/master alive until persist expires.
				if (action === "stop") {
					try {
						process.kill(pid, "SIGTERM");
					} catch {}
				}
			}
		});
	}
	await step("CM c stale master after docker restart", async () => {
		const options = mux("restart");
		try {
			await establish(options);
			checked(await run("docker", ["restart", container]));
			const result = await ssh(".argon/current/bin/argon start", undefined, options, 60_000);
			return `first post-restart start: ${result.ms} ms, exit=${result.code}, deadline=${result.timedOut}, stderr=${JSON.stringify(result.stderr.trim())}`;
		} finally {
			await run("ssh", [...options, "-O", "exit", host]);
		}
	});
	await step("CM d BatchMode and strict host key flags", async () => {
		const options = mux("flags");
		const strict = [
			"-oStrictHostKeyChecking=yes",
			"-oUserKnownHostsFile=/dev/null",
			"-oGlobalKnownHostsFile=/dev/null",
		];
		try {
			await establish(options);
			// CLI options precede config values. An empty trust store must reject a NEW connection.
			const cold = await ssh("true", undefined, [...strict, ...direct]);
			assert.equal(cold.code, 255);
			assert.match(cold.stderr, /Host key verification failed|No .* host key is known/);
			const warm = await ssh("true", undefined, [...strict, ...options]);
			checked(warm);
			return `BatchMode=yes throughout; empty trust store: fresh exit=${cold.code} (${cold.ms} ms), established mux exit=${warm.code} (${warm.ms} ms); mux does not revalidate host key`;
		} finally {
			await run("ssh", [...options, "-O", "exit", host]);
		}
	});
}

async function main() {
	assert.ok(
		process.argv.slice(2).every((arg) => ["--controlmaster", "--slow-link-only"].includes(arg)),
		"Usage: npm run smoke:ssh [-- --controlmaster|--slow-link-only]",
	);
	const ready = await step("preflight SSH and Docker", async () => {
		const results = await Promise.all([
			ssh("true"),
			run("docker", [
				"inspect",
				"--format",
				'{{index .Config.Labels "dev.argon.ssh-testbed"}} {{.State.Running}}',
				container,
			]),
		]);
		const errors = results.filter((r) => r.code !== 0).map((r) => r.stderr.trim());
		assert.equal(
			errors.length,
			0,
			`${errors.join("; ")}\nRun outside the sandbox; start testbed with npm run ssh-testbed -- up. Uses ${config}; never ~/.ssh/config.`,
		);
		assert.equal(checked(results[1]!), "1 true", "Expected running Argon-owned Docker SSH testbed");
		return "testbed reachable";
	});
	if (!ready) {
		console.log("SKIP steps 1–5 and ControlMaster: preflight blocked; no remote changes made");
		return;
	}
	const temp = await mkdtemp("/tmp/argon-ssh-");
	const ticker = setInterval(
		() => console.log("INFO still running SSH acceptance/build; waiting for bounded command completion"),
		30_000,
	);
	try {
		// Start from a known dev deployment, with the old service stopped before touching its source.
		const present = await ssh("test -x .argon/current/bin/argon");
		if (present.code === 0) await stop();
		await deploy();
		if (process.argv.includes("--controlmaster")) await controlMaster(temp);
		else if (process.argv.includes("--slow-link-only")) await slowLink();
		else await acceptance(temp);
	} finally {
		await step("restore dev deployment", async () => {
			// Docker restart may temporarily make ssh unavailable.
			for (let i = 0; i < 20; i++) {
				if ((await ssh("true")).code === 0) break;
				await delay(500);
			}
			await stop();
			await deploy();
			if (backupVersion) {
				checked(
					await ssh(
						`rm -rf .argon/releases/${quote(backupVersion)}; mv .argon/${quote(`ssh-acceptance-backup-${backupVersion}`)} .argon/releases/${quote(backupVersion)}`,
					),
				);
			}
			const service = await cli("start");
			assert.equal(service.version, "dev");
			return `current=releases/dev; running dev pid=${service.pid}`;
		});
		clearInterval(ticker);
		await rm(temp, { recursive: true, force: true });
	}
}
let backupVersion: string | undefined;
main()
	.catch((error) => {
		failed++;
		console.error(`FAIL runner: ${error.message}`);
	})
	.finally(() => {
		process.exitCode = failed ? 1 : 0;
	});
