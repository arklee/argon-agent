import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

export interface ServiceInfo {
	pid: number;
	version: string;
	mode: "systemd" | "detached";
	persistent: boolean;
	socket: string;
	startedAt: string;
	warning?: string;
}

export function layout(home: string) {
	return {
		home,
		run: join(home, "run"),
		lock: join(home, "run", "owner.lock"),
		token: join(home, "run", "token"),
		service: join(home, "run", "service.json"),
		logs: join(home, "logs"),
		log: join(home, "logs", "backend.log"),
	};
}
export type Layout = ReturnType<typeof layout>;

export async function privateDirectory(path: string, create: boolean): Promise<void> {
	if (create) await mkdir(path, { recursive: true, mode: 0o700 });
	const info = await lstat(path);
	if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700)
		throw new Error(`Expected a real directory owned by the current uid with mode 0700: ${path}`);
}

export async function prepare(home: string): Promise<Layout> {
	await mkdir(home, { recursive: true, mode: 0o700 });
	const paths = layout(await realpath(home));
	await privateDirectory(paths.run, true);
	await privateDirectory(paths.logs, true);
	return paths;
}

export async function atomicWrite(path: string, value: string): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	const file = await open(temporary, "wx", 0o600);
	try {
		await file.writeFile(value);
		await file.close();
		await rename(temporary, path);
	} finally {
		await file.close();
		await unlink(temporary).catch(() => {});
	}
}

export async function readService(paths: Layout): Promise<ServiceInfo | undefined> {
	try {
		const value = JSON.parse(await readFile(paths.service, "utf8")) as ServiceInfo;
		if (
			!Number.isSafeInteger(value.pid) ||
			value.pid <= 1 ||
			typeof value.version !== "string" ||
			(value.mode !== "systemd" && value.mode !== "detached") ||
			typeof value.persistent !== "boolean" ||
			typeof value.socket !== "string" ||
			typeof value.startedAt !== "string"
		)
			throw new Error("Invalid service.json");
		return value;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export function openLog(path: string): number {
	const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
	const info = fstatSync(fd);
	if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o600) {
		closeSync(fd);
		throw new Error("Backend log must be a regular file owned by the current uid with mode 0600");
	}
	return fd;
}

/** Reopen stdio after rotating: start's inherited descriptors still reference the old inode. */
export async function redirectServiceLog(paths: Layout): Promise<void> {
	const info = await lstat(paths.log).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
		return undefined;
	});
	if (info && (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))
		throw new Error("Backend log must be a private regular file owned by the current uid");
	if (info && info.size > 10 * 1024 * 1024) await rename(paths.log, `${paths.log}.1`);
	for (const fd of [1, 2]) {
		closeSync(fd);
		if (openLog(paths.log) !== fd) throw new Error("Could not redirect service stdio");
	}
}
