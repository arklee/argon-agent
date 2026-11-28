import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Duplex } from "node:stream";
import { tsImport } from "tsx/esm/api";
import WebSocket from "ws";
import { options, platform, root, run, version } from "./common.mjs";

const { PROTOCOL_VERSION } = await tsImport("../../packages/shared/src/protocol.ts", import.meta.url);
const args = options(process.argv.slice(2), ["--arch", "--dist"]);
const arch = args["--arch"];
const target = platform(arch);
const file = `argon-runtime-${version}-linux-${arch}.tar.gz`;
const archive = resolve(args["--dist"] ?? "dist/runtime", file);
const bytes = await readFile(archive);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const size = (await stat(archive)).size;
const container = `argon-runtime-smoke-${randomUUID()}`;
const timings = {};
async function step(name, action) {
	const start = performance.now();
	await action();
	timings[name] = Math.round(performance.now() - start);
	console.error(`${name}: ${timings[name]} ms`);
}
const docker = (argv, extra = {}) =>
	run("docker", ["exec", "-i", "-u", "argon", "-e", "HOME=/home/argon", "-w", "/home/argon", container, ...argv], {
		capture: true,
		...extra,
	});
const cli = async (...argv) => JSON.parse(await docker([".argon/current/bin/argon", ...argv]));
const bootstrap = () => docker(["sh", "/tmp/bootstrap.sh", version, file, sha256, String(size)]);
async function stage() {
	await docker(
		["sh", "-c", 'umask 077; mkdir -p .argon/staging; cat > "$HOME/.argon/staging/$1.part"', "stage", file],
		{ input: bytes },
	);
}
let bridge;
let socket;
try {
	await run("docker", [
		"run",
		"-d",
		"--name",
		container,
		"--platform",
		target,
		"--network",
		"none",
		"debian:bookworm-slim",
		"sleep",
		"infinity",
	]);
	await run("docker", [
		"exec",
		container,
		"sh",
		"-ec",
		"useradd -m -s /bin/sh argon; command -v tar gzip sha256sum flock; ! command -v node",
	]);
	for (const script of ["probe.sh", "bootstrap.sh"])
		await run("docker", [
			"cp",
			join(root, "packages/backend/src/remote/install", script),
			`${container}:/tmp/${script}`,
		]);
	await run("docker", ["cp", archive, `${container}:/tmp/${file}`]);
	await step("probe", async () => {
		const probe = await docker(["sh", "/tmp/probe.sh"]);
		assert.match(probe, /^os=linux$/m);
		assert.match(probe, new RegExp(`^arch=${arch}$`, "m"));
		assert.match(probe, /^missing=$/m);
		await docker(["sh", "-ec", "test ! -e .argon"]);
	});
	await stage();
	await step("install", async () =>
		assert.deepEqual(JSON.parse(await bootstrap()), { ok: true, version, activated: true, reused: false }),
	);
	let service;
	await step("start", async () => {
		service = await cli("start");
		assert.equal(service.ok, true);
		assert.equal(service.version, version);
	});
	await step("websocket", async () => {
		const cwd = (await docker(["mktemp", "-d"])).trim();
		bridge = spawn(
			"docker",
			[
				"exec",
				"-i",
				"-u",
				"argon",
				"-e",
				"HOME=/home/argon",
				"-w",
				"/home/argon",
				container,
				".argon/current/bin/argon",
				"bridge",
			],
			{ stdio: ["pipe", "pipe", "inherit"] },
		);
		const transport = Duplex.from({ readable: bridge.stdout, writable: bridge.stdin });
		socket = new WebSocket("ws://localhost", { createConnection: () => transport, handshakeTimeout: 10_000 });
		const messages = [];
		let wake;
		let failure;
		socket.on("message", (data) => {
			messages.push(JSON.parse(data.toString()));
			wake?.();
		});
		socket.on("error", (error) => {
			failure = error;
			wake?.();
		});
		async function receive(predicate) {
			const deadline = Date.now() + 30_000;
			while (Date.now() < deadline) {
				if (failure) throw failure;
				const index = messages.findIndex(predicate);
				if (index >= 0) return messages.splice(index, 1)[0];
				await new Promise((resolve) => {
					const timer = setTimeout(resolve, 100);
					wake = () => {
						clearTimeout(timer);
						resolve();
					};
				});
			}
			throw new Error("Protocol response timed out");
		}
		await once(socket, "open");
		socket.send(
			JSON.stringify({
				kind: "hello",
				protocolVersion: PROTOCOL_VERSION,
				token: service.token,
				clientName: "runtime-offline-smoke",
			}),
		);
		const welcome = await receive((frame) => frame.kind === "welcome" || frame.kind === "fatal");
		assert.equal(welcome.kind, "welcome");
		for (const [method, params] of [
			["sessions.create", { cwd }],
			["fs.listDir", { path: cwd }],
		]) {
			const id = randomUUID();
			socket.send(JSON.stringify({ kind: "request", id, method, params }));
			const response = await receive((frame) => frame.id === id);
			assert.equal(response.kind, "response");
			assert.equal(response.ok, true, JSON.stringify(response));
		}
		socket.close();
		await once(socket, "close", { signal: AbortSignal.timeout(10_000) });
		bridge.kill();
	});
	await step("stop", async () => {
		assert.equal((await cli("stop")).ok, true);
		assert.equal((await cli("wait-stopped", "--timeout", "30")).stopped, true);
	});
	await stage();
	await step("reuse", async () => assert.equal(JSON.parse(await bootstrap()).reused, true));
	await stage();
	await docker([
		"sh",
		"-ec",
		'printf x | dd of="$HOME/.argon/staging/$1.part" bs=1 seek=10 conv=notrunc 2>/dev/null',
		"tamper",
		file,
	]);
	await step("tampered", async () => {
		const result = await docker([
			"sh",
			"-c",
			'sh /tmp/bootstrap.sh "$@"; result=$?; test "$result" = 7 && test ! -e "$HOME/.argon/staging/$2.part"',
			"check",
			version,
			file,
			sha256,
			String(size),
		]);
		assert.equal(result, "");
	});
	console.log(JSON.stringify({ ok: true, arch, size, timings }, null, 2));
} finally {
	socket?.terminate();
	bridge?.kill();
	await run("docker", ["rm", "-f", container]);
}
