import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { entryVersion, FileOperations, projectEntry } from "./file-operations.ts";

let sandbox: string;
let cwd: string;
let operations: FileOperations;
const changed = vi.fn();

beforeEach(async () => {
	sandbox = await mkdtemp(join(tmpdir(), "argon-file-ops-"));
	cwd = join(sandbox, "project");
	await mkdir(cwd);
	operations = new FileOperations();
	changed.mockClear();
});

afterEach(async () => {
	await rm(sandbox, { recursive: true, force: true });
});

it("creates, renames, copies, moves and deletes project entries without overwriting an existing name", async () => {
	const folder = join(cwd, "文件夹");
	await operations.run("folder", cwd, { kind: "create", directory: cwd, name: "文件夹", isDir: true }, changed);
	const original = join(folder, "示例.txt");
	await operations.run("file", cwd, { kind: "create", directory: folder, name: "示例.txt", isDir: false }, changed);
	await writeFile(original, "source");
	const renamed = join(folder, "Test.txt");
	await operations.run("rename", cwd, { kind: "rename", path: original, name: "Test.txt" }, changed);
	const caseChanged = join(folder, "test.txt");
	await operations.run("case", cwd, { kind: "rename", path: renamed, name: "test.txt" }, changed);
	expect(await readdir(folder)).toEqual(["test.txt"]);
	const occupied = join(cwd, "test.txt");
	await writeFile(occupied, "existing");
	await expect(
		operations.run("collision", cwd, { kind: "copy", path: caseChanged, directory: cwd }, changed),
	).rejects.toMatchObject({ code: "conflict" });
	const copy = await operations.run(
		"copy",
		cwd,
		{ kind: "copy", path: caseChanged, directory: cwd, keepBoth: true },
		changed,
	);
	const copied = join(cwd, "test copy.txt");
	expect(copy.path).toBe(copied);
	expect(await readFile(copied, "utf8")).toBe("source");
	expect(await readFile(occupied, "utf8")).toBe("existing");
	const duplicate = await operations.run(
		"duplicate-folder",
		cwd,
		{ kind: "copy", path: folder, directory: cwd, keepBoth: true },
		changed,
	);
	const duplicatePath = join(cwd, "文件夹 copy");
	expect(duplicate.path).toBe(duplicatePath);
	expect(await readFile(join(duplicatePath, "test.txt"), "utf8")).toBe("source");

	const other = join(sandbox, "other");
	await mkdir(other);
	const moved = await operations.run(
		"move",
		other,
		{ kind: "move", path: folder, sourceCwd: cwd, directory: other },
		changed,
	);
	expect(moved).toEqual({ path: join(other, "文件夹"), previousPath: folder, directories: [cwd, other] });
	expect(await readFile(join(other, "文件夹", "test.txt"), "utf8")).toBe("source");
	expect(await readdir(cwd)).not.toContain("文件夹");
	const version = entryVersion(await lstat(copied));
	await operations.run("delete", cwd, { kind: "delete", path: copied, version }, changed);
	expect((await readdir(cwd)).sort()).toEqual(["test.txt", "文件夹 copy"]);
});

it("rejects recursive copies into a child, project escapes, and deletes confirmed for a different file", async () => {
	const directory = join(cwd, "parent");
	const child = join(directory, "child");
	await mkdir(child, { recursive: true });
	await expect(
		operations.run("recursive", cwd, { kind: "copy", path: directory, directory: child }, changed),
	).rejects.toMatchObject({ code: "bad_request" });
	const link = join(cwd, "link");
	const outside = join(sandbox, "outside");
	await mkdir(outside);
	await symlink(outside, link, "junction");
	await expect(
		operations.run("escape", cwd, { kind: "create", directory: link, name: "bad", isDir: false }, changed),
	).rejects.toMatchObject({ code: "bad_request" });
	const file = join(outside, "kept.txt");
	await writeFile(file, "safe");
	const version = entryVersion((await projectEntry(cwd, link)).info);
	await operations.run("unlink", cwd, { kind: "delete", path: link, version }, changed);
	expect(await readFile(file, "utf8")).toBe("safe");

	const stale = join(cwd, "stale.txt");
	await writeFile(stale, "old");
	const staleVersion = entryVersion(await lstat(stale));
	await writeFile(stale, "changed");
	await expect(
		operations.run("stale", cwd, { kind: "delete", path: stale, version: staleVersion }, changed),
	).rejects.toMatchObject({ code: "conflict" });
	expect(await readFile(stale, "utf8")).toBe("changed");
	await expect(operations.run("root", cwd, { kind: "delete", path: cwd, version: "" }, changed)).rejects.toMatchObject({
		code: "bad_request",
	});
});

it("returns the same pending operation and receipt on retry", async () => {
	const operation = { kind: "create", directory: cwd, name: "new.txt", isDir: false } as const;
	const pending = operations.run("same", cwd, operation, changed);
	expect(operations.status("same")).toEqual({ status: "pending" });
	expect(operations.run("same", cwd, operation, changed)).toBe(pending);
	const result = await pending;
	expect(operations.status("same")).toEqual({ status: "done", result });
	expect(() => operations.run("same", cwd, { ...operation, name: "other" }, changed)).toThrow();
	expect(changed).toHaveBeenCalledExactlyOnceWith([cwd]);
});
