#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const name = "argon-ssh-testbed";
const label = "dev.argon.ssh-testbed";
const home = join(homedir(), ".argon-testbed");
const key = join(home, "id_ed25519");
const config = join(home, "ssh_config");
const knownHosts = join(home, "known_hosts");
const [action, ...args] = process.argv.slice(2);
const throttle = args[0] === "--throttle" && args.length === 2 ? args[1] : undefined;
function run(command, argv, options = {}) {
	const result = spawnSync(command, argv, { encoding: "utf8", timeout: 30000, ...options });
	if (result.error || result.status !== 0) {
		throw new Error(`${command}: ${result.error?.message ?? result.stderr?.trim() ?? `exit ${result.status}`}`);
	}
	return result.stdout?.trim();
}
function inspect() {
	const ids = run("docker", ["ps", "-aq", "--filter", `name=^/${name}$`]);
	if (!ids) return null;
	const [container] = JSON.parse(run("docker", ["inspect", ids]));
	if (container.Config.Labels?.[label] !== "1") throw new Error(`Refusing to touch unrelated container ${name}.`);
	return container;
}
function setThrottle(id, rate) {
	const exec = (...argv) => run("docker", ["exec", id, ...argv]);
	// This helper owns these qdiscs on the dedicated test container only.
	for (const kind of ["root", "ingress"]) spawnSync("docker", ["exec", id, "tc", "qdisc", "del", "dev", "eth0", kind]);
	spawnSync("docker", ["exec", id, "ip", "link", "del", "argon-ifb"]);
	if (rate === "off") return;
	try {
		exec("ip", "link", "add", "argon-ifb", "type", "ifb");
		exec("ip", "link", "set", "argon-ifb", "up");
		for (const dev of ["eth0", "argon-ifb"])
			exec(
				"tc",
				"qdisc",
				"replace",
				"dev",
				dev,
				"root",
				"tbf",
				"rate",
				`${rate}kbit`,
				"burst",
				"32kbit",
				"latency",
				"400ms",
			);
		exec("tc", "qdisc", "add", "dev", "eth0", "handle", "ffff:", "ingress");
		exec(
			"tc",
			"filter",
			"add",
			"dev",
			"eth0",
			"parent",
			"ffff:",
			"protocol",
			"all",
			"u32",
			"match",
			"u32",
			"0",
			"0",
			"action",
			"mirred",
			"egress",
			"redirect",
			"dev",
			"argon-ifb",
		);
	} catch (error) {
		setThrottle(id, "off");
		throw error;
	}
}
async function main() {
	const validRate = (value) => typeof value === "string" && /^[1-9]\d*$/.test(value);
	if (
		!(
			(action === "up" && (args.length === 0 || (args.length === 2 && validRate(throttle)))) ||
			(["down", "status"].includes(action) && args.length === 0) ||
			(action === "throttle" && args.length === 1 && (args[0] === "off" || validRate(args[0])))
		)
	)
		throw new Error("Usage: npm run ssh-testbed -- up [--throttle <kbit>]|down|status|throttle <kbit|off>");
	try {
		run("docker", ["info", "--format", "{{.ServerVersion}}"]);
	} catch (error) {
		throw new Error(`Docker is unreachable. If using OrbStack, run 'orb start' and retry.\n${error.message}`);
	}
	const existing = inspect();
	if (action === "throttle") {
		if (!existing?.State.Running) throw new Error("Testbed is not running.");
		setThrottle(existing.Id, args[0]);
		console.log(`Bidirectional throttle: ${args[0] === "off" ? "off" : `${args[0]} kbit/s`}`);
		return;
	}
	if (action === "status") {
		console.log(existing?.State.Running ? "running" : "not running");
		return;
	}
	if (action === "down") {
		if (existing) run("docker", ["rm", "-f", existing.Id]);
		console.log("Testbed removed; keys and SSH config retained.");
		return;
	}
	if (existing) throw new Error("Testbed already exists. Use status, or down before up to rebuild it.");
	run("docker", ["build", "-t", name, fileURLToPath(new URL("../test/ssh/", import.meta.url))], {
		stdio: "inherit",
		timeout: 0,
	});
	mkdirSync(home, { recursive: true, mode: 0o700 });
	chmodSync(home, 0o700);
	if (!existsSync(key)) run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
	chmodSync(key, 0o600);
	if (!existsSync(`${key}.pub`))
		writeFileSync(`${key}.pub`, `${run("ssh-keygen", ["-y", "-f", key])}\n`, { mode: 0o600 });
	chmodSync(`${key}.pub`, 0o600);
	const id = run("docker", [
		"create",
		"--name",
		name,
		"--label",
		`${label}=1`,
		"-p",
		"127.0.0.1:2222:22",
		"--cap-add",
		"NET_ADMIN",
		name,
	]);
	try {
		run("docker", ["cp", `${key}.pub`, `${id}:/tmp/argon-authorized_keys`]);
		run("docker", ["start", id]);
		if (throttle) setThrottle(id, throttle);
		let scanned;
		const deadline = Date.now() + 30000;
		while (Date.now() < deadline) {
			const current = inspect();
			if (current?.Id !== id || !current.State.Running)
				throw new Error("Testbed exited or was replaced before SSH became ready.");
			const scan = spawnSync("ssh-keyscan", ["-T", "2", "-p", "2222", "-t", "ed25519", "127.0.0.1"], {
				encoding: "utf8",
				timeout: 3000,
			});
			if (scan.status === 0 && /^[^#\s]/m.test(scan.stdout)) {
				const expected = run("docker", ["exec", id, "cat", "/etc/ssh/ssh_host_ed25519_key.pub"])
					.split(/\s+/)
					.slice(0, 2)
					.join(" ");
				// Newer OpenSSH prints "# host SSH-2.0-…" banner comments on stdout too.
				const lines = scan.stdout
					.trim()
					.split("\n")
					.filter((line) => line.trim() && !line.startsWith("#"));
				if (!lines.every((line) => line.split(/\s+/).slice(1, 3).join(" ") === expected))
					throw new Error("SSH host key does not match our container.");
				scanned = `${lines.join("\n")}\n`;
				break;
			}
			await new Promise((resolve) => setTimeout(resolve, 300));
		}
		if (!scanned) throw new Error("Timed out waiting for testbed SSH.");
		writeFileSync(knownHosts, scanned, { mode: 0o600 });
		writeFileSync(
			config,
			`Host argon-testbed\n  HostName 127.0.0.1\n  Port 2222\n  User argon\n  IdentityFile "${key}"\n  IdentitiesOnly yes\n  UserKnownHostsFile "${knownHosts}"\n  StrictHostKeyChecking yes\n`,
			{ mode: 0o600 },
		);
		run("ssh", [
			"-F",
			config,
			"-oBatchMode=yes",
			"-oClearAllForwardings=yes",
			"-oConnectTimeout=5",
			"argon-testbed",
			"true",
		]);
		console.log("Ready: ssh -F ~/.argon-testbed/ssh_config argon-testbed");
	} catch (error) {
		run("docker", ["rm", "-f", id]);
		throw error;
	}
}
main().catch((error) => {
	console.error(error.message);
	process.exitCode = 1;
});
