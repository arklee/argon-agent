import { spawn } from "node:child_process";
import { constants, type Stats } from "node:fs";
import { type FileHandle, lstat, open, readdir, stat } from "node:fs/promises";
import { CliError } from "./errors.ts";

const perl = 'use Fcntl qw(:flock); open(my $fh, "<&=3") or exit 2; flock($fh, LOCK_EX|LOCK_NB) or exit 1; exit 0';
export type LockHelper = "flock" | "perl";

async function helper(fd: number): Promise<{ acquired: boolean; helper: LockHelper }> {
	for (const command of ["flock", "perl"] as const) {
		const code = await new Promise<number | undefined>((resolve, reject) => {
			const child = spawn(command, command === "flock" ? ["-n", "3"] : ["-e", perl], {
				stdio: ["ignore", "ignore", "ignore", fd],
			});
			child.once("error", (error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") resolve(undefined);
				else reject(error);
			});
			child.once("exit", (code) => resolve(code ?? 2));
		});
		if (code === undefined) continue;
		if (code === 0 || code === 1) return { acquired: code === 0, helper: command };
		throw new Error(`${command} owner lock helper failed (${code})`);
	}
	throw new CliError(4, "unsupported", "Owner locking requires flock or perl on PATH");
}

function same(a: Stats, b: Stats): boolean {
	return a.dev === b.dev && a.ino === b.ino;
}

export class OwnerLock {
	private constructor(
		readonly path: string,
		private readonly file: FileHandle,
		private readonly identity: Stats,
		readonly helper: LockHelper,
	) {}

	static async tryAcquire(path: string, create = true): Promise<OwnerLock | undefined> {
		const file = await open(path, constants.O_RDWR | constants.O_NOFOLLOW | (create ? constants.O_CREAT : 0), 0o600);
		try {
			const info = await file.stat();
			if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600)
				throw new Error("Owner lock must be a regular file owned by the current uid with mode 0600");
			const result = await helper(file.fd);
			if (!same(info, await lstat(path))) throw new Error("Owner lock file replaced during acquisition");
			if (result.acquired) return new OwnerLock(path, file, info, result.helper);
			await file.close();
			return undefined;
		} catch (error) {
			await file.close();
			throw error;
		}
	}

	async ownerIsCurrent(): Promise<boolean> {
		return lstat(this.path).then(
			(info) => same(info, this.identity),
			() => false,
		);
	}

	async close(): Promise<void> {
		await this.file.close();
	}
}

export const tryAcquire = OwnerLock.tryAcquire;

/** Uses a separate open file description. Closing it releases only our probe's lock. */
export async function isHeld(path: string): Promise<boolean> {
	try {
		const lock = await tryAcquire(path, false);
		if (!lock) return true;
		await lock.close();
		return false;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

/** Linux can reject stale/reused PIDs; inaccessible procfs falls back to the held-lock check. */
export async function pidHasLockFile(pid: number, path: string): Promise<boolean> {
	if (process.platform !== "linux") return true;
	const identity = await lstat(path);
	let entries: string[];
	try {
		entries = await readdir(`/proc/${pid}/fd`);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ENOENT";
	}
	for (const entry of entries) {
		const info = await stat(`/proc/${pid}/fd/${entry}`).catch(() => undefined);
		if (info && same(info, identity)) return true;
	}
	return false;
}
