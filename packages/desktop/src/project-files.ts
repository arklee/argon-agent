import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, sep } from "node:path";
import { canOpenInDefaultApp } from "@argon/shared";
import { projectEntry } from "../../backend/src/file-operations.ts";

export async function documentPath(cwd: string, path: string): Promise<string> {
	const entry = await projectEntry(cwd, path);
	if (entry.info.isSymbolicLink()) throw new Error("Symbolic links can be revealed in the file manager");
	const resolved = await realpath(entry.path);
	const root = await realpath(cwd);
	const child = relative(root, resolved);
	if (
		!child ||
		isAbsolute(child) ||
		child === ".." ||
		child.startsWith(`..${sep}`) ||
		resolved
			.split(sep)
			.slice(0, -1)
			.some((part) => !canOpenInDefaultApp(part, true))
	) {
		throw new Error("This path can only be revealed in the file manager");
	}
	const info = await stat(resolved);
	if (!canOpenInDefaultApp(basename(resolved), info.isDirectory())) {
		throw new Error("This path can only be revealed in the file manager");
	}
	if (info.isDirectory()) return resolved;
	if (!info.isFile() || (process.platform !== "win32" && (info.mode & 0o111) !== 0)) {
		throw new Error("Default apps are available for supported documents and images");
	}
	return resolved;
}
