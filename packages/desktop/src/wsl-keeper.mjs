// Installed by desktop into the private runtime run directory. No third-party dependencies.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";

const [home, expectedPid] = process.argv.slice(2);
const directory = `${home}/run`;
const privatePath = (path, directory = false) => {
	const s = lstatSync(path);
	if (
		s.uid !== process.getuid() ||
		(s.mode & 0o777) !== (directory ? 0o700 : 0o600) ||
		!(directory ? s.isDirectory() : s.isFile())
	)
		throw Error("Invalid private path");
	return s;
};
privatePath(directory, true);
const lockPath = `${directory}/wsl-keeper.lock`;
const fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
privatePath(lockPath);
const helper = (args, inherited = false) =>
	new Promise((resolve, reject) => {
		const child = spawn("flock", args, { stdio: inherited ? ["ignore", "ignore", "ignore", fd] : "ignore" });
		child.once("error", reject);
		child.once("exit", resolve);
	});
const acquired = await helper(["-n", "3"], true);
if (acquired !== 0) process.exit(acquired === 1 ? 0 : 1);
const inode = fstatSync(fd);
if (inode.ino !== lstatSync(lockPath).ino || inode.dev !== lstatSync(lockPath).dev) throw Error("Lock replaced");
privatePath(`${directory}/owner.lock`);
privatePath(`${directory}/service.json`);
const service = JSON.parse(readFileSync(`${directory}/service.json`, "utf8"));
if (String(service.pid) !== expectedPid) process.exit(1);
if ((await helper(["-n", `${directory}/owner.lock`, "true"])) !== 1) process.exit(1);
const statePath = `${directory}/wsl-keeper.json`;
const temp = `${statePath}.${randomUUID()}.tmp`;
const state = { pid: process.pid, backendPid: service.pid, startedAt: service.startedAt };
writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
renameSync(temp, statePath);
try {
	// This live WSL command holds the distro open until the service releases ownership.
	await helper(["--shared", `${directory}/owner.lock`, "true"]);
} finally {
	try {
		if (JSON.parse(readFileSync(statePath, "utf8")).pid === process.pid) unlinkSync(statePath);
	} catch {}
	closeSync(fd);
}
