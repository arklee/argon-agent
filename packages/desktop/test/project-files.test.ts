import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { documentPath } from "../src/project-files.ts";

it("only hands supported documents and ordinary project folders to the system default app", async () => {
	const sandbox = await mkdtemp(join(tmpdir(), "argon-native-files-"));
	try {
		const cwd = join(sandbox, "project");
		const folder = join(cwd, "资料");
		const document = join(folder, "readme.txt");
		const script = join(folder, "run.command");
		const bundle = join(cwd, "Example.app");
		const disguised = join(bundle, "readme.txt");
		const outside = join(sandbox, "outside");
		const alias = join(cwd, "alias");
		await mkdir(folder, { recursive: true });
		await mkdir(bundle);
		await mkdir(outside);
		await symlink(outside, alias, "junction");
		for (const path of [document, script, disguised]) await writeFile(path, "fixture");

		await expect(documentPath(cwd, document)).resolves.toBe(await realpath(document));
		await expect(documentPath(cwd, folder)).resolves.toBe(await realpath(folder));
		await expect(documentPath(cwd, script)).rejects.toThrow();
		await expect(documentPath(cwd, bundle)).rejects.toThrow();
		await expect(documentPath(cwd, disguised)).rejects.toThrow();
		await expect(documentPath(cwd, alias)).rejects.toThrow();
		await expect(documentPath(cwd, outside)).rejects.toThrow();
	} finally {
		await rm(sandbox, { recursive: true, force: true });
	}
});
