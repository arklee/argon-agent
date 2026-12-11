import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdtemp, readdir, readFile, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createGunzip } from "node:zlib";
import { isHeld } from "../runtime/lock.ts";
import { extractTar } from "./tar.ts";

const exec = promisify(execFile);
const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
class InstallError extends Error {
	constructor(
		readonly exitCode: number,
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}
export interface InstallOptions {
	home: string;
	archive: string;
	version: string;
	sha256: string;
	reinstall?: boolean;
}
async function existing(path: string) {
	return lstat(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return undefined;
		throw error;
	});
}
async function hash(path: string) {
	const digest = createHash("sha256");
	for await (const chunk of createReadStream(path)) digest.update(chunk);
	return digest.digest("hex");
}
async function releaseLink(home: string): Promise<string | undefined> {
	const info = await existing(join(home, "current"));
	if (!info) return undefined;
	if (!info.isSymbolicLink()) throw new Error("current must be a symlink");
	const target = resolve(home, await readlink(join(home, "current")));
	const version = basename(target);
	if (target !== join(home, "releases", version)) throw new Error("current is outside releases");
	return version;
}

/** Protect runtimes still starting (before service.json) and old bridge/CLI processes as well.
 * A missing/unreadable procfs makes collection unsafe; installation itself can still succeed.
 * Non-dumpable processes (e.g. `systemd --user`, which keeps a capability) hide their exe link even
 * from the same uid; their command line stays readable, so a release path is looked for there instead. */
async function inUse(releases: string): Promise<Set<string> | undefined> {
	const versions = new Set<string>();
	if (process.platform !== "linux") return versions;
	try {
		for (const pid of await readdir("/proc")) {
			if (!/^\d+$/.test(pid)) continue;
			try {
				if ((await lstat(`/proc/${pid}`)).uid !== process.getuid?.()) continue;
				let paths: string[];
				try {
					paths = [await readlink(`/proc/${pid}/exe`)];
				} catch (error) {
					const code = (error as NodeJS.ErrnoException).code;
					if (code !== "EACCES" && code !== "EPERM") throw error;
					paths = (await readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0");
				}
				for (const path of paths) {
					const at = path.indexOf(`${releases}/`);
					if (at !== -1) versions.add(path.slice(at + releases.length + 1).split("/")[0]!);
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as NodeJS.ErrnoException).code !== "ESRCH") {
					const status = await readFile(`/proc/${pid}/status`, "utf8").catch(() => "");
					process.stderr.write(
						`${JSON.stringify({ event: "runtime_gc_skipped", pid, uid: process.getuid?.(), code: (error as NodeJS.ErrnoException).code, syscall: (error as NodeJS.ErrnoException).syscall, status: status.split("\n").filter((line) => /^(Name|PPid|Uid|Gid|TracerPid):/.test(line)) })}\n`,
					);
					return undefined;
				}
			}
		}
		return versions;
	} catch (error) {
		process.stderr.write(
			`${JSON.stringify({ event: "runtime_gc_skipped", code: (error as NodeJS.ErrnoException).code, syscall: (error as NodeJS.ErrnoException).syscall })}\n`,
		);
		return undefined;
	}
}

/** Called only by bootstrap while its inherited fd 9 holds install.lock. */
export async function install(options: InstallOptions) {
	const { version, sha256 } = options;
	const home = resolve(options.home);
	const archive = resolve(options.archive);
	if (!VERSION.test(version) || !/^[a-f0-9]{64}$/.test(sha256))
		throw new InstallError(2, "bad_arguments", "Invalid version/hash");
	if (
		!["x64", "arm64"].some((arch) => archive === join(home, "staging", `argon-runtime-${version}-linux-${arch}.tar.gz`))
	)
		throw new InstallError(2, "bad_arguments", "Archive must be the versioned staging file");
	const releases = join(home, "releases");
	const target = join(releases, version);
	const boot = join(home, "staging", `${version}.boot`);
	const pointer = join(home, `.current-${randomUUID()}`);
	let temp: string | undefined;
	let trash: string | undefined;
	try {
		for (const directory of [home, releases, join(home, "staging"), join(home, "run")]) {
			const info = await lstat(directory);
			if (
				!info.isDirectory() ||
				info.isSymbolicLink() ||
				info.uid !== process.getuid?.() ||
				(info.mode & 0o777) !== 0o700
			)
				throw new Error("Installation directories must be private, owned directories");
		}
		const archiveInfo = await lstat(archive);
		if (!archiveInfo.isFile() || archiveInfo.isSymbolicLink() || (await hash(archive)) !== sha256)
			throw new InstallError(7, "corrupt", "Archive checksum mismatch");
		const previous = await releaseLink(home);
		const info = await existing(target);
		const reused = !!info && !options.reinstall;
		if (options.reinstall) {
			if (await isHeld(join(home, "run/owner.lock")))
				throw new InstallError(5, "locked", "Service must be stopped before reinstall");
		}
		if (info && !options.reinstall) {
			if (
				!info.isDirectory() ||
				info.isSymbolicLink() ||
				(await readFile(join(target, ".sha256"), "utf8").catch(() => "")).trim() !== sha256
			)
				throw new InstallError(8, "conflict", "Existing version has a different checksum");
		} else {
			temp = await mkdtemp(join(releases, `.tmp-${version}-`));
			const input = createReadStream(archive);
			const unzip = createGunzip();
			// Keep early stream errors handled while the extractor prepares its destination.
			// The async iterator still rejects with the original error.
			unzip.on("error", () => {});
			input.on("error", (error) => unzip.destroy(error));
			input.pipe(unzip);
			try {
				await extractTar(unzip, temp, version);
			} catch (error) {
				throw new InstallError(7, "corrupt", `Unsafe archive: ${String(error)}`);
			} finally {
				input.destroy();
				unzip.destroy();
			}
			try {
				const { stdout } = await exec(join(temp, "bin/argon"), ["version"], {
					timeout: 30_000,
					maxBuffer: 65536,
					env: { ...process.env, ARGON_HOME: home },
				});
				const result = JSON.parse(stdout);
				if (result.ok !== true || result.version !== version) throw new Error("Candidate version mismatch");
			} catch (error) {
				throw new InstallError(4, "unsupported", `Candidate check failed: ${String(error)}`);
			}
			if (options.reinstall && info) {
				trash = join(releases, `.trash-${version}-${randomUUID()}`);
				await rename(target, trash);
			}
			await rename(temp, target);
			temp = undefined;
			await writeFile(join(target, ".sha256"), `${sha256}\n`, { flag: "wx", mode: 0o644 });
		}
		await symlink(`releases/${version}`, pointer);
		await rename(pointer, join(home, "current"));
		// Service metadata may be stale, which only retains an extra release. If unreadable, GC is unsafe.
		const servicePath = join(home, "run/service.json");
		let serviceVersion: string | undefined;
		let canCollect = true;
		try {
			const service = JSON.parse(await readFile(servicePath, "utf8"));
			if (typeof service.version !== "string") canCollect = false;
			else serviceVersion = service.version;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") canCollect = false;
			// A service can hold owner.lock before publishing service.json. Don't collect in that window.
			// The lock file itself stays after the service stops, so test the lock, not the file.
			else if (await isHeld(join(home, "run/owner.lock")).catch(() => true)) canCollect = false;
		}
		// Reinstalling current must not forget the previously retained version.
		if (canCollect && previous !== version) {
			const active = await inUse(releases);
			const keep = new Set([version, previous, serviceVersion, ...(active ?? [])]);
			for (const entry of await readdir(releases, { withFileTypes: true })) {
				if (
					active &&
					entry.isDirectory() &&
					!keep.has(entry.name) &&
					(VERSION.test(entry.name) || entry.name === "dev")
				)
					await rm(join(releases, entry.name), { recursive: true });
			}
		}
		if (trash) {
			await rm(trash, { recursive: true, force: true });
			trash = undefined;
		}
		return { ok: true, version, activated: true, reused };
	} finally {
		if (temp) await rm(temp, { recursive: true, force: true });
		if (trash && !(await existing(target))) await rename(trash, target).catch(() => {});
		await rm(pointer, { force: true });
		await rm(archive, { force: true });
		await rm(boot, { recursive: true, force: true });
	}
}

async function main() {
	try {
		const args = process.argv.slice(2);
		const values: Record<string, string> = {};
		for (let i = 0; i < args.length; i += 2) {
			const key = args[i]!;
			const value = args[i + 1];
			if (key === "--reinstall" && value === undefined) {
				values[key] = "true";
				i--;
				continue;
			}
			if (!["--home", "--archive", "--version", "--sha256", "--reinstall"].includes(key) || !value || values[key])
				throw new InstallError(2, "bad_arguments", "Invalid installer arguments");
			values[key] = value;
		}
		if (Object.keys(values).length !== 4) throw new InstallError(2, "bad_arguments", "Missing installer arguments");
		console.log(
			JSON.stringify(
				await install({
					home: values["--home"]!,
					archive: values["--archive"]!,
					version: values["--version"]!,
					sha256: values["--sha256"]!,
					reinstall: values["--reinstall"] === "true",
				}),
			),
		);
	} catch (error) {
		const failure = error instanceof InstallError ? error : new InstallError(1, "internal", String(error));
		console.error(failure.message);
		console.log(JSON.stringify({ ok: false, code: failure.code, message: failure.message }));
		process.exitCode = failure.exitCode;
	}
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
