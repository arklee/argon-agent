/** Minimal file-system browsing for picking project folders. Runs on the backend machine. */

import { createHash, randomUUID } from "node:crypto";
import {
	chmod,
	cp,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve, win32 } from "node:path";
import type { DirEntry, FileContent, FileUnchanged } from "@argon/shared";

import { ignoredEntries } from "./git.ts";
import { resolveDisplayTarget } from "./path-target.ts";
import { RequestError } from "./request-error.ts";

export async function listDir(
	path: string | undefined,
	dirsOnly: boolean,
	tree = false,
	limit = 5000,
	includeHidden = false,
	includeIgnored = false,
): Promise<{ path: string; parent?: string; entries: DirEntry[]; truncated?: boolean }> {
	const target = resolve(path && path.length > 0 ? path.replace(/^~(?=$|[/\\])/, homedir()) : homedir());
	const info = await stat(target);
	if (!info.isDirectory()) throw new Error(`Not a directory: ${target}`);
	const dirents = await readdir(target, { withFileTypes: true });
	const ignored = tree
		? await ignoredEntries(
				target,
				dirents.map((entry) => entry.name + (entry.isDirectory() ? "/" : "")),
			)
		: new Set<string>();
	const entries: DirEntry[] = [];
	for (const dirent of dirents) {
		if (
			tree
				? dirent.name === ".git" ||
					(!includeIgnored &&
						(dirent.name === "node_modules" || ignored.has(dirent.name + (dirent.isDirectory() ? "/" : ""))))
				: !includeHidden && dirent.name.startsWith(".")
		)
			continue;
		const isDir = dirent.isDirectory();
		if (dirsOnly && !isDir) continue;
		entries.push({
			name: dirent.name,
			path: join(target, dirent.name),
			isDir,
			...(dirent.isSymbolicLink() ? { isSymlink: true } : {}),
			...(tree && includeIgnored && ignored.has(dirent.name + (isDir ? "/" : "")) ? { ignored: true } : {}),
		});
	}
	entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
	const parent = dirname(target);
	return {
		path: target,
		parent: parent !== target ? parent : undefined,
		entries: tree ? entries.slice(0, limit) : entries,
		...(tree && entries.length > limit ? { truncated: true } : {}),
	};
}

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/**
 * Store a file the client uploaded (browsers cannot hand over paths) under `$ARGON_HOME/uploads`, so
 * the agent can read it. Returns the backend-side path. The name is reduced to a safe basename.
 */
export async function saveUpload(argonHome: string, name: string, base64: string): Promise<{ path: string }> {
	const data = Buffer.from(base64, "base64");
	if (data.length > MAX_UPLOAD_BYTES) throw new Error(`File too large (max ${MAX_UPLOAD_BYTES / 1024 / 1024} MB)`);
	const path = await uploadDestination(argonHome, name);
	await writeFile(path, data, { mode: 0o600 });
	return { path };
}

/** Shared destination policy for whole-frame and chunked uploads. */
export async function uploadDestination(argonHome: string, name: string): Promise<string> {
	const safeName = basename(name)
		.replace(/[^\w.\- ]+/g, "_")
		.slice(0, 120);
	const dir = join(argonHome, "uploads", new Date().toISOString().slice(0, 10), randomUUID().slice(0, 8));
	await mkdir(dir, { recursive: true, mode: 0o700 });
	return join(dir, !safeName || safeName === "." || safeName === ".." ? "file" : safeName);
}

const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_MIME_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
};

/** Bounded reads for previews; paths and file IO belong exclusively to the backend. */
export async function readFileForDisplay(target: string, cwd: string | undefined): Promise<FileContent>;
export async function readFileForDisplay(
	target: string,
	cwd: string | undefined,
	ifChanged?: { size: number; modifiedAt: number },
	literal?: boolean,
): Promise<FileContent | FileUnchanged>;
export async function readFileForDisplay(
	target: string,
	cwd: string | undefined,
	ifChanged?: { size: number; modifiedAt: number },
	literal?: boolean,
): Promise<FileContent | FileUnchanged> {
	try {
		if (literal && !isAbsolute(target)) throw new RequestError("bad_request", "Expected an absolute file path");
		const resolved = literal ? { path: target } : resolveDisplayTarget(target, cwd);
		const info = await stat(resolved.path);
		if (!info.isFile()) throw new RequestError("bad_request", `Not a regular file: ${resolved.path}`);
		const base = { ...resolved, size: info.size, modifiedAt: info.mtimeMs };
		if (ifChanged && ifChanged.size === info.size && ifChanged.modifiedAt === info.mtimeMs)
			return { path: resolved.path, size: info.size, modifiedAt: info.mtimeMs, unchanged: true };
		const mimeType = IMAGE_MIME_TYPES[extname(resolved.path).toLowerCase()];
		if (mimeType && info.size > MAX_IMAGE_BYTES) return { ...base, kind: "image" };
		const handle = await open(resolved.path, "r");
		try {
			// Read one extra byte for images, four for text (one complete UTF-8 character).
			const limit = mimeType ? MAX_IMAGE_BYTES + 1 : MAX_TEXT_BYTES + 4;
			const buffer = Buffer.alloc(Math.min(info.size + 1, limit));
			let length = 0;
			let eof = false;
			while (length < buffer.length) {
				const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
				if (bytesRead === 0) {
					eof = true;
					break;
				}
				length += bytesRead;
			}
			const bytes = buffer.subarray(0, length);
			if (mimeType) {
				return {
					...base,
					kind: "image",
					...(length <= MAX_IMAGE_BYTES ? { image: { mimeType, data: bytes.toString("base64") } } : {}),
				};
			}
			if (bytes.subarray(0, 8192).includes(0)) return { ...base, kind: "binary" };
			const truncated = length > MAX_TEXT_BYTES || info.size > MAX_TEXT_BYTES;
			let text: string;
			try {
				// Validate the lookahead too, but allow a pending character at a non-EOF read boundary.
				new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: !eof });
				text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, MAX_TEXT_BYTES), {
					stream: truncated,
				});
			} catch {
				return { ...base, kind: "binary" };
			}
			if (truncated) {
				const newline = text.lastIndexOf("\n");
				if (newline >= 0) text = text.slice(0, newline + 1);
			}
			return { ...base, kind: "text", text, ...(truncated ? { truncated: true } : { hash: sha256(bytes) }) };
		} finally {
			await handle.close();
		}
	} catch (error) {
		if (error instanceof RequestError) throw error;
		const code = (error as NodeJS.ErrnoException).code;
		throw new RequestError(
			code === "ENOENT" || code === "ENOTDIR" ? "not_found" : "bad_request",
			error instanceof Error ? error.message : String(error),
		);
	}
}

const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;

function validateFsPath(target: string): string {
	if (!target || target.includes("\0")) {
		throw new RequestError("bad_request", "Invalid path");
	}
	const expanded = target.replace(/^~(?=$|[/\\])/, homedir());
	if (!isAbsolute(expanded) && !win32.isAbsolute(expanded))
		throw new RequestError("bad_request", "Path must be absolute");
	return isAbsolute(expanded) ? resolve(expanded) : win32.resolve(expanded);
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** Save through symlinks, preserving the target's mode and UTF-8 BOM. */
export async function writeTextFile(
	target: string,
	text: string,
	expected?: { size: number; modifiedAt: number; hash?: string },
	force = false,
): Promise<{ path: string; size: number; modifiedAt: number; hash: string }> {
	const path = validateFsPath(target);
	let bytes = Buffer.from(text, "utf8");
	if (bytes.length > MAX_TEXT_BYTES) throw new RequestError("bad_request", "Text exceeds 1 MiB");
	let temp: string | undefined;
	try {
		let realTarget: string;
		let exists = true;
		try {
			realTarget = await realpath(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT" || !force) throw error;
			realTarget = join(await realpath(dirname(path)), basename(path));
			exists = false;
		}
		let mode: number | undefined;
		if (exists) {
			const info = await stat(realTarget);
			if (!info.isFile()) throw new RequestError("bad_request", `Not a regular file: ${path}`);
			const bom = Buffer.from([0xef, 0xbb, 0xbf]);
			let hasBom = false;
			if (expected && !force && expected.hash !== undefined) {
				if (info.size > MAX_TEXT_BYTES) {
					throw new RequestError("conflict", "File changed on disk since it was read");
				}
				const current = await readFile(realTarget);
				if (sha256(current) !== expected.hash) {
					throw new RequestError("conflict", "File changed on disk since it was read");
				}
				hasBom = current.subarray(0, 3).equals(bom);
			} else {
				if (expected && !force && (info.size !== expected.size || info.mtimeMs !== expected.modifiedAt)) {
					throw new RequestError("conflict", "File changed on disk since it was read");
				}
				const head = Buffer.alloc(3);
				const readHandle = await open(realTarget, "r");
				try {
					const { bytesRead } = await readHandle.read(head, 0, 3, 0);
					hasBom = bytesRead === 3 && head.equals(bom);
				} finally {
					await readHandle.close();
				}
			}
			if (hasBom && !bytes.subarray(0, 3).equals(bom)) {
				bytes = Buffer.concat([bom, bytes]);
				if (bytes.length > MAX_TEXT_BYTES) throw new RequestError("bad_request", "Text exceeds 1 MiB");
			}
			mode = info.mode;
		}
		const tempPath = join(dirname(realTarget), `.${basename(realTarget)}.argon-${randomUUID().slice(0, 8)}.tmp`);
		const handle = await open(tempPath, "wx");
		temp = tempPath;
		try {
			await handle.writeFile(bytes);
		} finally {
			await handle.close();
		}
		if (mode !== undefined) await chmod(temp, mode);
		try {
			await rename(temp, realTarget);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (process.platform !== "win32" || (code !== "EPERM" && code !== "EBUSY")) throw error;
			await new Promise((resolve) => setTimeout(resolve, 50));
			await rename(temp, realTarget);
		}
		temp = undefined;
		const info = await stat(realTarget);
		return { path, size: info.size, modifiedAt: info.mtimeMs, hash: sha256(bytes) };
	} catch (error) {
		if (error instanceof RequestError) throw error;
		const code = (error as NodeJS.ErrnoException).code;
		throw new RequestError(
			code === "ENOENT" || code === "ENOTDIR" ? "not_found" : "bad_request",
			error instanceof Error ? error.message : String(error),
		);
	} finally {
		if (temp) await unlink(temp).catch(() => {});
	}
}

async function refuseProtectedPath(path: string): Promise<void> {
	const home = resolve(homedir());
	if (dirname(path) === path || path === home)
		throw new RequestError("bad_request", "Cannot move or delete root or home");
	const [targetReal, homeReal] = await Promise.all([
		realpath(path).catch(() => undefined),
		realpath(home).catch(() => undefined),
	]);
	if (targetReal && homeReal && targetReal === homeReal)
		throw new RequestError("bad_request", "Cannot move or delete home");
}

/**
 * Whether the directory entry itself exists, without following symlinks: a dangling link is an entry
 * that rename / cp would replace. Only ENOENT means absent; other errors (EACCES…) are passed on.
 */
async function entryExists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

/** not_found unless the entry (possibly a dangling symlink) exists. */
async function requireEntry(path: string): Promise<void> {
	await lstat(path);
}

/** conflict when anything, including a dangling symlink, already has the target's name. */
async function refuseExisting(path: string): Promise<void> {
	if (await entryExists(path)) throw new RequestError("conflict", `Target already exists: ${path}`);
}

function mapFsError(error: unknown): never {
	if (error instanceof RequestError) throw error;
	const code = (error as NodeJS.ErrnoException).code;
	if (code === "ENOENT" || code === "ENOTDIR") {
		throw new RequestError("not_found", error instanceof Error ? error.message : String(error));
	}
	if (code === "EEXIST") {
		throw new RequestError("conflict", error instanceof Error ? error.message : String(error));
	}
	throw new RequestError("bad_request", error instanceof Error ? error.message : String(error));
}

export async function createFile(target: string): Promise<{ path: string }> {
	const resolved = validateFsPath(target);
	try {
		const handle = await open(resolved, "wx");
		await handle.close();
		return { path: resolved };
	} catch (error) {
		mapFsError(error);
	}
}

export async function createDir(target: string): Promise<{ path: string }> {
	const resolved = validateFsPath(target);
	try {
		await mkdir(resolved, { recursive: false });
		return { path: resolved };
	} catch (error) {
		mapFsError(error);
	}
}

export async function renameEntry(from: string, to: string): Promise<{ path: string }> {
	const fromResolved = validateFsPath(from);
	const toResolved = validateFsPath(to);
	try {
		await refuseProtectedPath(fromResolved);
		await requireEntry(fromResolved);
		await refuseExisting(toResolved);
		await rename(fromResolved, toResolved);
		return { path: toResolved };
	} catch (error) {
		mapFsError(error);
	}
}

export async function deleteEntry(target: string): Promise<{ ok: true }> {
	const resolved = validateFsPath(target);
	try {
		await refuseProtectedPath(resolved);
		await requireEntry(resolved);
		await rm(resolved, { recursive: true, force: false });
		return { ok: true };
	} catch (error) {
		mapFsError(error);
	}
}

export async function copyEntry(from: string, to: string): Promise<{ path: string }> {
	const fromResolved = validateFsPath(from);
	const toResolved = validateFsPath(to);
	try {
		await requireEntry(fromResolved);
		await refuseExisting(toResolved);
		await cp(fromResolved, toResolved, { recursive: true, errorOnExist: true, force: false });
		return { path: toResolved };
	} catch (error) {
		mapFsError(error);
	}
}

export async function downloadFile(target: string): Promise<{ name: string; data: string; mimeType: string }> {
	const resolved = validateFsPath(target);
	try {
		const info = await stat(resolved);
		if (!info.isFile()) {
			throw new RequestError("bad_request", "Cannot download a directory");
		}
		if (info.size > MAX_DOWNLOAD_BYTES) {
			throw new RequestError("bad_request", "File is too large to download (max 20 MiB)");
		}
		const buf = await readFile(resolved);
		return {
			name: basename(resolved),
			data: buf.toString("base64"),
			mimeType: "application/octet-stream",
		};
	} catch (error) {
		mapFsError(error);
	}
}
