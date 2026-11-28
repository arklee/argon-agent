import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
// These are orchestration tests, not a substitute for a live Docker/SSH acceptance run.
function fixture(t, mode = "version") {
	const dir = mkdtempSync(join(tmpdir(), "argon-ssh-scripts-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const log = join(dir, "calls.jsonl");
	const mock = `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { spawnSync } from 'node:child_process';
const tool = basename(process.argv[1]);
const args = process.argv.slice(2);
const input = tool === 'ssh' && args.at(-1) === 'sh -s' ? readFileSync(0, 'utf8') : '';
appendFileSync(process.env.CALL_LOG, JSON.stringify({tool, args, input}) + '\\n');
if (input) {
  const syntax = spawnSync('/bin/sh', ['-n'], {input, encoding:'utf8'});
  if (syntax.status !== 0) { console.error(syntax.stderr); process.exit(90); }
}
if (tool === 'docker') { console.error('daemon unavailable'); process.exit(1); }
if (input.includes('ARGON_PROBE=')) {
  console.log('Remote: Linux aarch64');
  console.log('ARGON_PROBE=' + JSON.stringify({node:"/opt/node's bin/node",home:"/home/argon's home",version:'v24.11.1'}));
}
if (tool === 'ssh' && args.at(-1) === '.argon/current/bin/argon version') {
  if (process.env.MOCK_MODE === 'unsupported') { console.error('Unknown command: version'); process.exit(2); }
  if (process.env.MOCK_MODE === 'broken') { console.error('Cannot find module tsx'); process.exit(1); }
  console.log('{"ok":true,"version":"dev"}');
}
`;
	for (const tool of ["ssh", "rsync", "docker"]) writeFileSync(join(dir, tool), mock, { mode: 0o755 });
	return {
		run(script, args = [], env = {}) {
			return spawnSync(process.execPath, [join(root, "scripts", script), ...args], {
				encoding: "utf8",
				env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, CALL_LOG: log, MOCK_MODE: mode, ...env },
			});
		},
		calls: () =>
			readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line)),
	};
}

test("deploy keeps SSH options, confines rsync deletion, and generates quoted POSIX shell", (t) => {
	const f = fixture(t);
	const result = f.run("remote-dev-deploy.mjs", ["target", "-F", "/tmp/config with spaces"], {
		ARGON_SSH_CONFIG: "/ignored",
	});
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /"ok":true/);
	const calls = f.calls();
	for (const call of calls.filter((call) => call.tool === "ssh")) {
		assert.deepEqual(call.args.slice(0, 2), ["-F", "/tmp/config with spaces"]);
		assert.ok(call.args.includes("-oBatchMode=yes"));
		assert.ok(call.args.includes("-oClearAllForwardings=yes"));
	}
	const sync = calls.find((call) => call.tool === "rsync");
	assert.equal(sync.args.at(-1), "target:.argon-dev/repo/");
	assert.ok(sync.args.includes("--delete"));
	assert.ok(!sync.args.includes("--delete-excluded"));
	for (const pattern of [
		"node_modules/",
		".git/",
		"out/",
		"dist/",
		"/packages/desktop/.search-tools/",
		"*.log",
		".claude/",
	]) {
		assert.ok(sync.args.includes(`--exclude=${pattern}`));
	}
	assert.match(sync.args[sync.args.indexOf("-e") + 1], /'-F' '\/tmp\/config with spaces'/);
	const install = calls.find((call) => call.input.includes("npm ci"));
	assert.match(install.input, /npm ci --omit=optional --ignore-scripts=false --include=dev/);
	assert.match(install.input, /lock.sha256/);
	const launcher = calls.find((call) => call.input.includes("chmod 0755"));
	assert.match(launcher.input, /tsx\/dist\/esm\/index.mjs/);
	assert.match(launcher.input, /mv -Tf/);
	assert.match(launcher.input, /umask 077/);
	const expression = launcher.input.match(/printf '%s' ([\s\S]*?) > "\$launcher"/)[1];
	const rendered = spawnSync("/bin/sh", ["-c", `printf '%s' ${expression}`], { encoding: "utf8" });
	assert.equal(rendered.status, 0, rendered.stderr);
	assert.equal(spawnSync("/bin/sh", ["-n"], { input: rendered.stdout }).status, 0);
	assert.match(rendered.stdout, /#!/);
	assert.ok(rendered.stdout.includes('"$@"'));
	assert.ok(rendered.stdout.includes("--import"));
});

test("deploy honors ARGON_SSH_CONFIG and tolerates an unimplemented version command", (t) => {
	const f = fixture(t, "unsupported");
	const result = f.run("remote-dev-deploy.mjs", ["target"], { ARGON_SSH_CONFIG: "/tmp/env-config" });
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /does not support 'version' yet/);
	assert.deepEqual(f.calls()[0].args.slice(0, 2), ["-F", "/tmp/env-config"]);
});

test("deploy does not hide launcher failures as missing CLI support", (t) => {
	const f = fixture(t, "broken");
	const result = f.run("remote-dev-deploy.mjs", ["target"]);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /Cannot find module tsx/);
});

test("unreachable Docker gives actionable advice without starting OrbStack", (t) => {
	const f = fixture(t);
	const result = f.run("ssh-testbed.mjs", ["up"]);
	assert.equal(result.status, 1);
	assert.match(result.stderr, /orb start/);
	assert.equal(f.calls().length, 1);
	assert.equal(f.calls()[0].tool, "docker");
});
