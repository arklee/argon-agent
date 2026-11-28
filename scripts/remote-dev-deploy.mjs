#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
const args = process.argv.slice(2);
let alias;
let config = process.env.ARGON_SSH_CONFIG;
for (let i = 0; i < args.length; i++) {
	if (args[i] === "-F" && args[i + 1]) config = args[++i];
	else if (!alias && /^[a-zA-Z0-9_][a-zA-Z0-9_.@-]*$/.test(args[i])) alias = args[i];
	else fail("Usage: npm run remote:dev-deploy -- <alias> [-F <ssh_config>]");
}
if (!alias) fail("Usage: npm run remote:dev-deploy -- <alias> [-F <ssh_config>]");
if (config) config = resolve(config.startsWith("~/") ? join(homedir(), config.slice(2)) : config);
const sshArgs = [
	...(config ? ["-F", config] : []),
	"-oBatchMode=yes",
	"-oClearAllForwardings=yes",
	"-oConnectTimeout=10",
];
function fail(message) {
	console.error(message);
	process.exit(1);
}
function run(command, argv, options = {}) {
	const result = spawnSync(command, argv, { cwd: repo, encoding: "utf8", timeout: 0, ...options });
	if (result.error || result.status !== 0)
		throw new Error(`${command}: ${result.error?.message ?? result.stderr?.trim() ?? `exit ${result.status}`}`);
	return result.stdout?.trim();
}
function ssh(script, options = {}) {
	return run("ssh", [...sshArgs, alias, "sh -s"], { input: script, ...options });
}

try {
	// Login-shell initialization is intentional: non-interactive SSH may have no Node on PATH.
	const probe = `set -eu
printf 'Remote: %s %s\\n' "$(uname -s)" "$(uname -m)"
node=$(command -v node) || { echo 'Node >= 24 is required in the login shell PATH.' >&2; exit 1; }
case "$node" in /*) ;; *) echo 'Node must resolve to an absolute executable path.' >&2; exit 1 ;; esac
"$node" -e ${quote(`if (Number(process.versions.node.split(".")[0]) < 24) { console.error("Node >= 24 required; found " + process.version); process.exit(1); } console.log("ARGON_PROBE=" + JSON.stringify({ node: process.execPath, home: process.env.HOME, version: process.version }));`)}
`;
	const output = ssh(`exec sh -lc ${quote(probe)}\n`, { timeout: 30000 });
	const marker = output.split("\n").find((line) => line.startsWith("ARGON_PROBE="));
	if (!marker) throw new Error(`Could not read remote login-shell Node environment:\n${output}`);
	const remote = JSON.parse(marker.slice("ARGON_PROBE=".length));
	if (!remote.home?.startsWith("/") || !remote.node?.startsWith("/"))
		throw new Error("Remote HOME and Node must be absolute paths.");
	console.log(
		output
			.split("\n")
			.filter((line) => !line.startsWith("ARGON_PROBE="))
			.join("\n"),
	);
	console.log(`Using ${remote.version}: ${remote.node}`);
	const remoteRepo = `${remote.home}/.argon-dev/repo`;
	const hash = createHash("sha256")
		.update(readFileSync(join(repo, "package-lock.json")))
		.digest("hex");
	ssh('set -eu\numask 077\nmkdir -p "$HOME/.argon-dev/repo"\n');
	console.log(`Syncing source to ${alias}:~/.argon-dev/repo/`);
	run(
		"rsync",
		[
			"-az",
			"--delete",
			"--exclude=node_modules/",
			"--exclude=.git/",
			"--exclude=out/",
			"--exclude=dist/",
			"--exclude=/packages/desktop/.search-tools/",
			"--exclude=*.log",
			"--exclude=.claude/",
			"-e",
			["ssh", ...sshArgs].map(quote).join(" "),
			`${repo}`,
			`${alias}:.argon-dev/repo/`,
		],
		{ stdio: "inherit" },
	);
	const install = `set -eu
cd ${quote(remoteRepo)}
# Include devDependencies even if the login environment defaults to production: patch-package and tsx are needed.
export PATH=${quote(dirname(remote.node))}:"$PATH"
previous=$(cat "$HOME/.argon-dev/lock.sha256" 2>/dev/null || :)
if [ "$previous" != ${quote(hash)} ] || [ ! -f node_modules/tsx/dist/esm/index.mjs ] || [ ! -x node_modules/.bin/patch-package ]; then
  started=$(date +%s)
  npm ci --omit=optional --ignore-scripts=false --include=dev
  test -x node_modules/.bin/patch-package
  test -f node_modules/tsx/dist/esm/index.mjs
  printf '%s\\n' ${quote(hash)} > "$HOME/.argon-dev/lock.sha256.tmp"
  mv -f "$HOME/.argon-dev/lock.sha256.tmp" "$HOME/.argon-dev/lock.sha256"
  printf 'npm ci completed in %s seconds\\n' "$(( $(date +%s) - started ))"
else
  echo 'package-lock.json unchanged; skipping npm ci.'
fi
`;
	ssh(`exec sh -lc ${quote(install)}\n`, { stdio: ["pipe", "inherit", "inherit"] });
	const launcher = `#!/bin/sh\nexec ${quote(remote.node)} --import ${quote(`${remoteRepo}/node_modules/tsx/dist/esm/index.mjs`)} ${quote(`${remoteRepo}/packages/backend/src/main.ts`)} "$@"\n`;
	ssh(`set -eu
umask 077
mkdir -p "$HOME/.argon"
mkdir -p "$HOME/.argon/releases/dev/bin"
cd "$HOME/.argon"
launcher="releases/dev/bin/.argon.$$"
link=".current.$$"
trap 'rm -f "$launcher" "$link"' 0
printf '%s' ${quote(launcher)} > "$launcher"
chmod 0755 "$launcher"
mv -f "$launcher" releases/dev/bin/argon
ln -s releases/dev "$link"
mv -Tf "$link" current
`);
	console.log("Installed ~/.argon/current -> releases/dev");
	const version = spawnSync("ssh", [...sshArgs, alias, ".argon/current/bin/argon version"], {
		encoding: "utf8",
		timeout: 30000,
	});
	if (version.status === 0) console.log(version.stdout.trim());
	else if (
		version.status === 2 ||
		/unknown (command|argument)|unrecognized.*version|unsupported.*version/i.test(
			`${version.stdout}\n${version.stderr}`,
		)
	) {
		console.log(
			`Note: the runtime CLI does not support 'version' yet.\n${version.stdout ?? ""}${version.stderr ?? ""}`.trim(),
		);
	} else {
		throw new Error(
			`Launcher version check failed: ${version.error?.message ?? `${version.stdout ?? ""}${version.stderr ?? ""}`.trim()}`,
		);
	}
} catch (error) {
	fail(error.message);
}
