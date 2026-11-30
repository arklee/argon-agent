import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { artifactFile, publicKeyOf, sha256Hex, signManifest } from "../../backend/src/remote/install/manifest.ts";
import { installExitMessage, parseProbe, resumeOffset, unsupported, updateAvailable } from "../src/runtime/model.ts";
import { createPackageSource, verifyArtifact } from "../src/runtime/package.ts";
import { createRuntimeTransport } from "../src/runtime/transport.ts";

const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function directory() {
	const dir = await mkdtemp(join(tmpdir(), "argon-runtime-"));
	dirs.push(dir);
	return dir;
}
const payload = Buffer.from("runtime package");
const artifact = {
	platform: "linux" as const,
	arch: "x64" as const,
	file: artifactFile("1.2.3", "x64"),
	size: payload.length,
	sha256: sha256Hex(payload),
	glibcMin: "2.28",
	nodeVersion: "24.0.0",
};
it("parses probes without losing equals in values and accepts dev deployments", () => {
	const probe = parseProbe(
		'os=linux\narch=x64\nglibc=2.31\nmissing=\nhome=/home/a=b\ncurrent=dev\ninstalled=dev 1.2.3\nstatus={"ok":true}\n',
	);
	expect(probe.current).toBe("dev");
	expect(probe.home).toBe("/home/a=b");
	expect(unsupported(probe, artifact)).toBeUndefined();
	for (const glibc of ["", "musl", "2.27"]) expect(unsupported({ ...probe, glibc }, artifact)).toMatch(/libc/);
	expect(unsupported({ ...probe, missing: "tar gzip" }, artifact)).toBe("Missing remote commands: tar gzip");
	expect(unsupported({ ...probe, os: "darwin" }, artifact)).toMatch(/OS/);
	expect(unsupported({ ...probe, arch: "riscv64" }, artifact)).toMatch(/architecture/);
	expect(unsupported(probe)).toMatch(/artifact/);
});
it.each([
	["1.2.3", "1.2.2", true],
	["1.2.3", "dev", false],
	["1.2.3", "1.3.0", false],
	["1.2.3", "1.2.3+build", false],
	["1.2.3", "1.2.3-rc.1", true],
	["1.2.3-rc.10", "1.2.3-rc.2", true],
	["1.2.3-rc.1", "1.2.3", false],
	["1.2.3-alpha", "1.2.3-1", true],
	["1.2.3-alpha.1", "1.2.3-alpha", true],
])("compares %s to %s", (available, remote, expected) => expect(updateAvailable(available, remote)).toBe(expected));
it("validates offsets and maps all installation failures", () => {
	expect(resumeOffset(" 12\n", 12)).toBe(12);
	for (const value of ["-1", "13", "", "1\n0", "NaN"]) expect(() => resumeOffset(value, 12)).toThrow();
	for (const code of [2, 4, 5, 7, 8, 1])
		expect(installExitMessage(code)).toMatch(/Invalid|unsupported|lock|corrupt|already|failed/);
});
it("deletes cached packages with wrong size or hash", async () => {
	const path = join(await directory(), artifact.file);
	for (const data of [Buffer.from("short"), Buffer.alloc(payload.length)]) {
		await writeFile(path, data);
		await expect(verifyArtifact(path, artifact)).rejects.toThrow(/mismatch/);
		await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
	}
});
it("verifies signed manifests and removes the whole version cache on signature failure", async () => {
	const root = await directory(),
		dist = join(root, "dist"),
		cache = join(root, "cache");
	await mkdir(dist);
	const key = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
	const data = Buffer.from(
		JSON.stringify({ schema: 1, version: "1.2.3", protocolVersion: 2, minProtocolVersion: 2, artifacts: [artifact] }),
	);
	await writeFile(join(dist, "argon-runtime-manifest.json"), data);
	await writeFile(join(dist, "argon-runtime-manifest.json.sig"), signManifest(data, key));
	await writeFile(join(dist, artifact.file), payload);
	const source = createPackageSource({
		version: "1.2.3",
		cache,
		dist,
		keys: [publicKeyOf(key)],
		fetch: async () => {
			throw new Error("unexpected network");
		},
	});
	expect((await source.manifest()).version).toBe("1.2.3");
	expect(await readFile(await source.artifact(artifact, () => {}))).toEqual(payload);
	await writeFile(join(cache, "1.2.3", "argon-runtime-manifest.json"), Buffer.from("tampered"));
	await expect(source.manifest()).rejects.toThrow();
	await expect(stat(join(cache, "1.2.3"))).rejects.toMatchObject({ code: "ENOENT" });
});
it("resumes through injected SSH, quotes positional filenames, and streams only the suffix", async () => {
	const root = await directory(),
		path = join(root, "package"),
		uploaded = join(root, "uploaded");
	await writeFile(path, payload);
	const calls: string[][] = [];
	const fake: typeof spawn = ((command: string, args: string[], options: Parameters<typeof spawn>[2]) => {
		expect(command).toBe("ssh");
		calls.push(args);
		const query = args.at(-1)!.includes("wc -c");
		return spawn(
			process.execPath,
			[
				"-e",
				query
					? "process.stdout.write('4\\n')"
					: "process.stdin.pipe(require('node:fs').createWriteStream(process.env.UPLOADED))",
			],
			{ ...options, env: { ...process.env, UPLOADED: uploaded } },
		);
	}) as typeof spawn;
	const progress: number[] = [];
	await createRuntimeTransport(false, {}, fake).upload("host", artifact.file, path, payload.length, (done) =>
		progress.push(done),
	);
	expect(await readFile(uploaded)).toEqual(payload.subarray(4));
	expect(progress[0]).toBe(4);
	expect(progress.at(-1)).toBe(payload.length);
	expect(calls[0]?.at(-1)).toContain(`'sh' '${artifact.file}.part'`);
	expect(calls[1]?.at(-1)).toContain("$HOME/.argon/staging/$1");
});

it("does not upload when the entire staging file already exists", async () => {
	let calls = 0;
	const fake = ((_command: string, _args: string[], options: Parameters<typeof spawn>[2]) => {
		calls++;
		return spawn(process.execPath, ["-e", `process.stdout.write('${payload.length}\\n')`], options);
	}) as typeof spawn;
	await createRuntimeTransport(false, {}, fake).upload("host", artifact.file, "/unused", payload.length, () => {});
	expect(calls).toBe(1);
});
it("requires a confirmed stopped report and maps stop timeout", async () => {
	const calls: string[] = [];
	const fake = ((_command: string, args: string[], options: Parameters<typeof spawn>[2]) => {
		const command = args.at(-1)!;
		calls.push(command);
		return spawn(
			process.execPath,
			[
				"-e",
				command.includes("wait-stopped") ? "process.exit(6)" : 'process.stdout.write(\'{"ok":true,"stopping":true}\')',
			],
			options,
		);
	}) as typeof spawn;
	await expect(createRuntimeTransport(false, {}, fake).restart("host")).rejects.toThrow("Stop not confirmed");
	expect(calls).toHaveLength(2);
	expect(calls[1]).toContain("'wait-stopped' '--timeout' '30'");
});
it("removes partial downloads on oversized artifacts", async () => {
	const cache = await directory();
	const source = createPackageSource({
		version: "1.2.3",
		cache,
		keys: [],
		fetch: async () => new Response(Buffer.alloc(artifact.size + 1)),
	});
	await expect(source.artifact(artifact, () => {})).rejects.toThrow("exceeds expected size");
	await expect(stat(join(cache, "1.2.3", `${artifact.file}.part`))).rejects.toMatchObject({ code: "ENOENT" });
	await expect(stat(join(cache, "1.2.3", artifact.file))).rejects.toMatchObject({ code: "ENOENT" });
});
it("does not offer updates based on malformed semver", () => {
	for (const version of ["2.0.0-01", "2.0.0-rc..1", "02.0.0", "2.0.0+"])
		expect(updateAvailable(version, "1.0.0")).toBe(false);
});

it("uses WSL argument boundaries and reports WSL failures without SSH diagnostics", async () => {
	const fake = ((command: string, args: string[], options: Parameters<typeof spawn>[2]) => {
		expect(command).toBe("wsl.exe");
		expect(args).toEqual(["-d", "Arch Linux", "-u", "alice", "--cd", "~", "--exec", "sh", "-s"]);
		return spawn(
			process.execPath,
			[
				"-e",
				"process.stdin.resume();process.stdin.on('end',()=>{process.stderr.write('Permission denied');process.exit(1)})",
			],
			options,
		);
	}) as typeof spawn;
	await expect(
		createRuntimeTransport(false, {}, fake).probe({ distro: "Arch Linux", user: "alice" }, "echo test"),
	).rejects.toThrow("WSL command failed");
});

it("downloads runtime artifacts from the active release source (GitHub or CNB)", async () => {
	const cache = await directory();
	let activeSource: "github" | "cnb" = "cnb";
	const urls: string[] = [];
	const source = createPackageSource({
		version: "1.2.3",
		cache,
		keys: [],
		source: () => activeSource,
		fetch: async (url) => {
			urls.push(url);
			return new Response(payload);
		},
	});
	await source.artifact(artifact, () => {});
	expect(urls).toEqual([`https://cnb.cool/ark1ee/argon/-/releases/download/v1.2.3/${artifact.file}`]);

	await rm(join(cache, "1.2.3", artifact.file));
	activeSource = "github";
	await source.artifact(artifact, () => {});
	expect(urls[1]).toBe(`https://github.com/arklee/argon-agent/releases/download/v1.2.3/${artifact.file}`);
});
