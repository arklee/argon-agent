import { mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { copyEntry, createDir, createFile, deleteEntry, downloadFile, renameEntry } from "./fs-api.ts";

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "argon-fs-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

it("manages files and directories without overwriting targets", async () => {
	const folder = join(dir, "folder");
	const file = join(folder, "file.txt");
	await expect(createDir(folder)).resolves.toEqual({ path: folder });
	await expect(createFile(file)).resolves.toEqual({ path: file });
	await writeFile(file, "hello");
	await expect(createFile(file)).rejects.toMatchObject({ code: "conflict" });
	await expect(createDir(folder)).rejects.toMatchObject({ code: "conflict" });
	await expect(copyEntry(file, file)).rejects.toMatchObject({ code: "conflict" });
	await expect(renameEntry(file, folder)).rejects.toMatchObject({ code: "conflict" });
	const copy = join(dir, "copy");
	await copyEntry(folder, copy);
	expect(await readFile(join(copy, "file.txt"), "utf8")).toBe("hello");
	const moved = join(dir, "moved");
	await renameEntry(copy, moved);
	expect(await downloadFile(join(moved, "file.txt"))).toMatchObject({ data: Buffer.from("hello").toString("base64") });
	await expect(downloadFile(moved)).rejects.toMatchObject({ code: "bad_request" });
	await expect(deleteEntry(moved)).resolves.toEqual({ ok: true });
	for (const operation of [() => renameEntry(moved, copy), () => copyEntry(moved, copy), () => deleteEntry(moved)])
		await expect(operation()).rejects.toMatchObject({ code: "not_found" });
});

it("treats dangling symlinks as existing entries", async () => {
	const file = join(dir, "file.txt");
	await writeFile(file, "hello");
	const dangling = join(dir, "dangling");
	await symlink(join(dir, "missing"), dangling);
	await expect(renameEntry(file, dangling)).rejects.toMatchObject({ code: "conflict" });
	await expect(copyEntry(file, dangling)).rejects.toMatchObject({ code: "conflict" });
	expect(await readlink(dangling)).toBe(join(dir, "missing"));
	expect(await readFile(file, "utf8")).toBe("hello");
	// The link itself can be renamed and deleted.
	const moved = join(dir, "moved-link");
	await expect(renameEntry(dangling, moved)).resolves.toEqual({ path: moved });
	await expect(deleteEntry(moved)).resolves.toEqual({ ok: true });
});

it("rejects relative paths and protects root and home", async () => {
	for (const operation of [
		() => createFile("relative"),
		() => createDir("relative"),
		() => renameEntry("relative", dir),
		() => copyEntry(dir, "relative"),
		() => deleteEntry("relative"),
		() => downloadFile("relative"),
	])
		await expect(operation()).rejects.toMatchObject({ code: "bad_request" });
	for (const path of [homedir(), parse(dir).root]) {
		await expect(deleteEntry(path)).rejects.toMatchObject({ code: "bad_request" });
		await expect(renameEntry(path, join(dir, "target"))).rejects.toMatchObject({ code: "bad_request" });
	}
	if (process.platform !== "win32") {
		const link = join(dir, "home-link");
		await symlink(homedir(), link);
		await expect(deleteEntry(link)).rejects.toMatchObject({ code: "bad_request" });
		await expect(renameEntry(link, join(dir, "target"))).rejects.toMatchObject({ code: "bad_request" });
	}
});
