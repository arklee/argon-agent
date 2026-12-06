import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import yaml from "js-yaml";
import { afterEach, expect, it } from "vitest";
import { mergeReleaseArtifacts } from "../../../scripts/merge-release-artifacts.mjs";

const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir() {
	const dir = await mkdtemp(join(tmpdir(), "argon-merge-artifacts-"));
	dirs.push(dir);
	return dir;
}

it("merges Windows latest.yml manifests across architectures and preserves distinct Linux manifests", async () => {
	const root = await tempDir();
	const input = join(root, "raw");
	const output = join(root, "merged");

	await mkdir(join(input, "argon-windows-x64"), { recursive: true });
	await mkdir(join(input, "argon-windows-arm64"), { recursive: true });
	await mkdir(join(input, "argon-linux-x64"), { recursive: true });
	await mkdir(join(input, "argon-linux-arm64"), { recursive: true });

	await writeFile(join(input, "argon-windows-x64", "Argon-0.1.30-win-x64.exe"), "x64-exe");
	await writeFile(
		join(input, "argon-windows-x64", "latest.yml"),
		yaml.dump({
			version: "0.1.30",
			files: [{ url: "Argon-0.1.30-win-x64.exe", sha512: "sha-x64", size: 7 }],
			path: "Argon-0.1.30-win-x64.exe",
			sha512: "sha-x64",
			releaseDate: "2026-12-07T00:00:00.000Z",
		}),
	);

	await writeFile(join(input, "argon-windows-arm64", "Argon-0.1.30-win-arm64.exe"), "arm64-exe");
	await writeFile(
		join(input, "argon-windows-arm64", "latest.yml"),
		yaml.dump({
			version: "0.1.30",
			files: [{ url: "Argon-0.1.30-win-arm64.exe", sha512: "sha-arm64", size: 9 }],
			path: "Argon-0.1.30-win-arm64.exe",
			sha512: "sha-arm64",
			releaseDate: "2026-12-07T00:00:05.000Z",
		}),
	);

	await writeFile(join(input, "argon-linux-x64", "latest-linux.yml"), "version: 0.1.30\n");
	await writeFile(join(input, "argon-linux-arm64", "latest-linux-arm64.yml"), "version: 0.1.30\n");

	mergeReleaseArtifacts(input, output);

	const mergedFiles = await readdir(output);
	expect(mergedFiles.sort()).toEqual([
		"Argon-0.1.30-win-arm64.exe",
		"Argon-0.1.30-win-x64.exe",
		"latest-linux-arm64.yml",
		"latest-linux.yml",
		"latest.yml",
	]);

	const parsed = yaml.load(await readFile(join(output, "latest.yml"), "utf8")) as {
		version: string;
		path: string;
		sha512: string;
		files: Array<{ url: string; sha512: string; size: number }>;
	};
	expect(parsed.version).toBe("0.1.30");
	expect(parsed.path).toBe("Argon-0.1.30-win-x64.exe");
	expect(parsed.sha512).toBe("sha-x64");
	expect(parsed.files).toEqual([
		{ url: "Argon-0.1.30-win-arm64.exe", sha512: "sha-arm64", size: 9 },
		{ url: "Argon-0.1.30-win-x64.exe", sha512: "sha-x64", size: 7 },
	]);
});

it("throws when non-latest.yml artifact names collide across subdirectories", async () => {
	const root = await tempDir();
	const input = join(root, "raw");
	const output = join(root, "merged");

	await mkdir(join(input, "a"), { recursive: true });
	await mkdir(join(input, "b"), { recursive: true });
	await writeFile(join(input, "a", "Argon-0.1.30-linux-x64.AppImage"), "a");
	await writeFile(join(input, "b", "Argon-0.1.30-linux-x64.AppImage"), "b");

	expect(() => mergeReleaseArtifacts(input, output)).toThrow(/Duplicate release artifact/);
});
