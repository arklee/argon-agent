/**
 * Run on Windows with Node + ws and an already installed, isolated Linux runtime.
 * node wsl-lifecycle-prototype.mjs start|check|stop DISTRO USER ARGON_HOME STATE_FILE [--hold]
 * Launch `start` outside the SSH job (e.g. Win32_Process.Create), then let it exit or kill
 * only that launcher. Wait >= 120 seconds without entering WSL before running `check`.
 * Prototype only: the keeper has a 10-minute safety timeout; no desktop integration.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";

const [action, distro, user, home, stateFile, hold] = process.argv.slice(2);
assert.equal(process.platform, "win32", "The tested parent must run on Windows");
assert.ok(["start", "check", "stop"].includes(action) && distro && user && home?.startsWith("/") && stateFile);
const base = ["-d", distro, "-u", user, "--"];
const runtime = `${home}/current/bin/argon`;
const run = (args) => execFileSync("wsl.exe", [...base, ...args], { encoding: "utf8", timeout: 60_000 });
const cli = (...args) => JSON.parse(run([runtime, ...args, "--home", home]));
const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
const report = (value) => console.log(JSON.stringify(value));

async function identity(token) {
	const child = spawn("wsl.exe", [...base, runtime, "bridge", "--home", home], {
		stdio: ["pipe", "pipe", "inherit"],
		windowsHide: true,
	});
	const transport = Duplex.from({ readable: child.stdout, writable: child.stdin });
	child.on("error", (error) => transport.destroy(error));
	const socket = new WebSocket("ws://localhost", { createConnection: () => transport, handshakeTimeout: 15_000 });
	const frames = [];
	let failure;
	socket.on("message", (data) => {
		try {
			frames.push(JSON.parse(data.toString()));
		} catch (error) {
			failure = error;
		}
	});
	socket.on("error", (error) => {
		failure = error;
	});
	async function receive(predicate) {
		for (let i = 0; i < 300; i++) {
			if (failure) throw failure;
			const index = frames.findIndex(predicate);
			if (index >= 0) return frames.splice(index, 1)[0];
			await delay(100);
		}
		throw new Error("Protocol response timeout");
	}
	try {
		await once(socket, "open", { signal: AbortSignal.timeout(20_000) });
		socket.send(JSON.stringify({ kind: "hello", protocolVersion: 2, token, clientName: "wsl-lifecycle-prototype" }));
		const welcome = await receive((frame) => frame.kind === "welcome" || frame.kind === "fatal");
		assert.equal(welcome.kind, "welcome");
		assert.equal(typeof welcome.instanceId, "string");
		socket.send(JSON.stringify({ kind: "request", id: "list", method: "fs.listDir", params: { path: home } }));
		assert.equal((await receive((frame) => frame.id === "list")).ok, true);
		return welcome.instanceId;
	} finally {
		socket.terminate();
		child.kill();
	}
}

if (action === "start") {
	const service = cli("start");
	assert.equal(service.ok, true);
	// The backend owns this exclusive lock. A blocking shared acquisition keeps a real
	// WSL command open, then exits as soon as the backend releases its lock. No polling.
	const keeper = spawn(
		"wsl.exe",
		[...base, "flock", "--shared", "--timeout", "600", `${home}/run/owner.lock`, "true"],
		{ detached: true, stdio: "ignore", windowsHide: true },
	);
	await once(keeper, "spawn");
	keeper.unref();
	await delay(2000);
	assert.ok(alive(keeper.pid), "Keeper exited before readiness");
	const instanceId = await identity(service.token);
	const state = {
		distro,
		user,
		home,
		keeperPid: keeper.pid,
		launcherPid: process.pid,
		backendPid: service.pid,
		instanceId,
		startedAt: Date.now(),
	};
	writeFileSync(stateFile, JSON.stringify(state)); // Never persist the runtime token.
	report({ action, ...state });
	if (hold === "--hold") setInterval(() => {}, 10_000);
} else {
	const state = JSON.parse(readFileSync(stateFile, "utf8"));
	assert.deepEqual([state.distro, state.user, state.home], [distro, user, home]);
	const elapsedMs = Date.now() - state.startedAt;
	// First observe from Windows only; entering a stopped distro would restart it.
	const listing = execFileSync("wsl.exe", ["--list", "--verbose"]).toString("utf16le").trim();
	report({ action, elapsedMs, listing, launcherAlive: alive(state.launcherPid), keeperAlive: alive(state.keeperPid) });
	assert.ok(alive(state.keeperPid), "Keeper did not survive");
	const status = cli("status"); // Do not call start: recovery would hide a failed keepalive.
	assert.equal(status.running, true);
	assert.equal(status.reachable, true);
	const instanceId = await identity(run(["cat", `${home}/run/token`]).trim());
	assert.equal(instanceId, state.instanceId, "Backend instance changed");
	report({ action, sameInstance: true, instanceId, elapsedMs });
	if (action === "stop") {
		assert.equal(cli("stop").ok, true);
		assert.equal(cli("wait-stopped", "--timeout", "30").stopped, true);
		for (let i = 0; i < 100 && alive(state.keeperPid); i++) await delay(100);
		assert.equal(alive(state.keeperPid), false, "Keeper remained after service stop");
		report({ action, serviceStopped: true, keeperExited: true });
	}
}
