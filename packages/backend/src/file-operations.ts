import { constants, type Stats } from "node:fs";
import {
	copyFile,
	cp,
	lstat,
	mkdir,
	mkdtemp,
	open,
	readdir,
	realpath,
	rename,
	rm,
	rmdir,
	stat,
} from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { type FileMutation, type FileMutationReceipt, type FileMutationResult, isValidFileName } from "@argon/shared";
import { RequestError } from "./request-error.ts";

function errno(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

function absolute(value: string): string {
	if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0")) {
		throw new RequestError("bad_request", "Expected an absolute backend path");
	}
	return resolve(value);
}

function within(root: string, path: string): string {
	const child = relative(root, path);
	if (isAbsolute(child) || child === ".." || child.startsWith(`..${sep}`)) {
		throw new RequestError("bad_request", "Path is outside the project");
	}
	return child;
}

function projectPath(cwd: string, path: string): string {
	const target = absolute(path);
	const child = within(absolute(cwd), target);
	if (child.split(sep).some((name) => name.toLowerCase() === ".git")) {
		throw new RequestError("bad_request", "Git metadata cannot be changed from the file tree");
	}
	return target;
}

export async function projectDirectory(cwd: string, path: string): Promise<string> {
	const target = projectPath(cwd, path);
	projectPath(await realpath(absolute(cwd)), await realpath(target));
	if (!(await stat(target)).isDirectory()) throw new RequestError("bad_request", "Target is not a directory");
	return target;
}

export async function projectEntry(cwd: string, path: string) {
	const target = projectPath(cwd, path);
	if (!within(absolute(cwd), target)) throw new RequestError("bad_request", "Cannot modify the project root");
	await projectDirectory(cwd, dirname(target));
	return { path: target, info: await lstat(target) };
}

export function entryVersion(info: Stats): string {
	return [info.dev, info.ino, info.mode, info.size, info.mtimeMs, info.ctimeMs].join(":");
}

export function checkEntryVersion(info: Stats, version: string): void {
	if (entryVersion(info) !== version) throw new RequestError("conflict", "The entry changed since it was selected");
}

function validName(value: string): string {
	if (!isValidFileName(value, process.platform === "win32")) {
		throw new RequestError("bad_request", "Invalid file or folder name");
	}
	return value;
}

async function lookup(path: string): Promise<Stats | undefined> {
	try {
		return await lstat(path);
	} catch (error) {
		if (errno(error) !== "ENOENT") throw error;
	}
}

function nameConflict(): RequestError {
	return new RequestError("conflict", "An entry with that name already exists");
}

async function copyEntry(source: string, destination: string, info: Stats): Promise<void> {
	if (info.isFile()) {
		await copyFile(source, destination, constants.COPYFILE_EXCL);
		return;
	}
	const options = { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true };
	if (info.isSymbolicLink()) {
		await cp(source, destination, options);
		return;
	}
	if (!info.isDirectory()) throw new RequestError("bad_request", "Unsupported file type");
	// Stage the tree on the destination volume. A failed copy never exposes a partial destination
	// or has to clean up a directory that another process may already be using.
	const staging = await mkdtemp(join(dirname(destination), ".argon-copy-"));
	try {
		const copied = join(staging, "entry");
		await cp(source, copied, options);
		await renameEntry(copied, destination, info);
	} finally {
		await rm(staging, { recursive: true, force: true }).catch(() => {});
	}
}

/** Detect additions, replacements and edits while copying before a cross-volume move unlinks the source. */
async function snapshot(path: string, visit: (path: string, version: string) => void): Promise<void> {
	const info = await lstat(path);
	visit(path, entryVersion(info));
	if (info.isDirectory()) {
		for (const child of await readdir(path)) await snapshot(join(path, child), visit);
	}
}

/** Reserve a vacant destination before Node's replacing rename. On Windows a directory rename
 * itself fails if another directory occupies the destination. */
async function renameEntry(source: string, destination: string, info: Stats): Promise<void> {
	const directory = info.isDirectory();
	if (directory && process.platform === "win32") {
		await rename(source, destination);
		return;
	}
	if (directory) await mkdir(destination);
	else await (await open(destination, "wx")).close();
	try {
		await rename(source, destination);
	} catch (error) {
		await (directory ? rmdir(destination) : rm(destination)).catch(() => {});
		throw error;
	}
}

export async function mutateFile(cwd: string, operation: FileMutation): Promise<FileMutationResult> {
	if (!operation || typeof operation !== "object") throw new RequestError("bad_request", "Missing file operation");
	if (operation.kind === "create") {
		const directory = await projectDirectory(cwd, operation.directory);
		const path = join(directory, validName(operation.name));
		if (typeof operation.isDir !== "boolean") throw new RequestError("bad_request", "Invalid entry type");
		if (operation.isDir) await mkdir(path);
		else await (await open(path, "wx")).close();
		return { path, directories: [directory] };
	}
	if (!["rename", "copy", "move", "delete"].includes(operation.kind)) {
		throw new RequestError("bad_request", "Unknown file operation");
	}
	const sourceRoot = operation.kind === "copy" || operation.kind === "move" ? (operation.sourceCwd ?? cwd) : cwd;
	const { path: source, info } = await projectEntry(sourceRoot, operation.path);
	const parent = dirname(source);
	if (operation.kind === "delete") {
		checkEntryVersion(info, operation.version);
		await rm(source, { recursive: info.isDirectory() });
		return { previousPath: source, directories: [parent] };
	}
	if (operation.kind === "rename") {
		const name = validName(operation.name);
		const path = join(parent, name);
		if (path === source) return { path, directories: [parent] };
		const existing = await lookup(path);
		if (existing) {
			const caseOnly = basename(source).toLowerCase() === name.toLowerCase();
			const sameEntry = existing.dev === info.dev && existing.ino === info.ino;
			if (!caseOnly || !sameEntry || (await readdir(parent)).includes(name)) throw nameConflict();
			await rename(source, path);
		} else {
			await renameEntry(source, path, info);
		}
		return { path, previousPath: source, directories: [parent] };
	}
	const directory = await projectDirectory(cwd, operation.directory);
	if (info.isDirectory()) {
		const sourceReal = await realpath(source);
		const destinationReal = await realpath(directory);
		const child = relative(sourceReal, destinationReal);
		if (!child || (!isAbsolute(child) && child !== ".." && !child.startsWith(`..${sep}`))) {
			throw new RequestError("bad_request", "Cannot copy or move a folder into itself");
		}
	}
	const name = basename(source);
	const extension = info.isDirectory() ? "" : extname(name);
	const stem = extension ? parse(name).name : name;
	for (let index = 0; index < 1000; index++) {
		const suffix = index === 1 ? " copy" : ` copy ${index}`;
		const path = join(directory, index === 0 ? name : stem + suffix + extension);
		if (operation.kind === "move" && source === path) return { path, directories: [directory] };
		try {
			if (await lookup(path)) throw nameConflict();
			if (operation.kind === "copy") {
				await copyEntry(source, path, info);
				return { path, directories: [directory] };
			}
			try {
				await renameEntry(source, path, info);
			} catch (error) {
				if (errno(error) !== "EXDEV") throw error;
				checkEntryVersion(await lstat(source), entryVersion(info));
				const before = new Map<string, string>();
				await snapshot(source, (entry, version) => before.set(entry, version));
				await copyEntry(source, path, info);
				try {
					await snapshot(source, (entry, version) => {
						if (before.get(entry) !== version) throw new Error("Source changed");
						before.delete(entry);
					});
					if (before.size > 0) throw new Error("Source changed");
					await rm(source, { recursive: info.isDirectory() });
				} catch {
					throw new RequestError("internal", `Copied to ${path}, but could not remove the original`);
				}
			}
			return { path, previousPath: source, directories: [...new Set([parent, directory])] };
		} catch (error) {
			if (errno(error) !== "EEXIST" && !(error instanceof RequestError && error.code === "conflict")) throw error;
			if (!operation.keepBoth) throw nameConflict();
		}
	}
	throw nameConflict();
}

export function fileRequestError(error: unknown): RequestError {
	if (error instanceof RequestError) return error;
	const code = errno(error);
	if (code === "EEXIST" || code === "ENOTEMPTY" || code === "ERR_FS_CP_EEXIST") return nameConflict();
	return new RequestError(
		code === "ENOENT" ? "not_found" : "internal",
		error instanceof Error ? error.message : String(error),
	);
}

/** Keeps recent results for reconnects and serializes mutations from Argon clients. */
export class FileOperations {
	private readonly entries = new Map<
		string,
		{
			signature: string;
			receipt: FileMutationReceipt;
			promise: Promise<FileMutationResult>;
		}
	>();
	private queue: Promise<unknown> = Promise.resolve();

	status(id: string): FileMutationReceipt {
		return this.entries.get(id)?.receipt ?? { status: "unknown" };
	}

	run(id: string, cwd: string, operation: FileMutation, changed: (directories: string[]) => void) {
		if (typeof id !== "string" || !/^[a-z0-9-]{1,80}$/i.test(id)) {
			throw new RequestError("bad_request", "Invalid file operation ID");
		}
		const signature = JSON.stringify([cwd, operation]);
		const existing = this.entries.get(id);
		if (existing) {
			if (existing.signature !== signature) throw new RequestError("bad_request", "File operation ID already used");
			return existing.promise;
		}
		if (this.entries.size >= 256) {
			const finished = [...this.entries].find(([, entry]) => entry.receipt.status !== "pending");
			if (!finished) throw new RequestError("bad_request", "Too many pending file operations");
			this.entries.delete(finished[0]);
		}
		const promise = this.queue
			.then(() => mutateFile(cwd, operation))
			.then(
				(result) => {
					entry.receipt = { status: "done", result };
					changed(result.directories);
					return result;
				},
				(error) => {
					const failure = fileRequestError(error);
					entry.receipt = { status: "failed", error: { code: failure.code, message: failure.message } };
					throw failure;
				},
			);
		const entry = { signature, receipt: { status: "pending" } as FileMutationReceipt, promise };
		this.entries.set(id, entry);
		this.queue = promise.catch(() => {});
		return promise;
	}
}
