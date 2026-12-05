/** Internal entry: runs only in the target-platform node:24-bookworm container. */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	chmod,
	copyFile,
	cp,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { build } from "esbuild";
import { tsImport } from "tsx/esm/api";
import { NODE_VERSION, options, platform, root, run, version } from "./common.mjs";

const transfer = await tsImport("../../packages/backend/src/search-tools-transfer.ts", import.meta.url);
const searchManifest = JSON.parse(
	await readFile(new URL("../../packages/backend/src/search-tools-manifest.json", import.meta.url), "utf8"),
);
const mirror = transfer.toolsMirror(process.env.ARGON_TOOLS_MIRROR || "github");

const args = options(process.argv.slice(2), ["--arch", "--allow-glibc"]);
const arch = args["--arch"];
platform(arch);
if (process.platform !== "linux" || process.arch !== arch || root !== "/src/")
	throw new Error("Use build.mjs to build in Docker");
const top = `argon-${version}`;
const destination = `/tmp/runtime/${top}`;
await rm("/tmp/runtime", { recursive: true, force: true });
for (const dir of ["app", "tools", "node/bin", "bin"]) await mkdir(join(destination, dir), { recursive: true });
const external = /^(?!@argon\/|\.{1,2}(?:\/|$)|[A-Za-z]:[\\/])[^/\\\0]/;
await build({
	entryPoints: ["./packages/backend/src/main.ts"],
	outdir: join(destination, "app"),
	outExtension: { ".js": ".mjs" },
	bundle: true,
	splitting: true,
	format: "esm",
	platform: "node",
	target: "node24",
	chunkNames: "chunks/[name]-[hash]",
	define: { __ARGON_VERSION__: JSON.stringify(version) },
	plugins: [
		{
			name: "external-third-party",
			setup(api) {
				api.onResolve({ filter: /.*/ }, (args) =>
					external.test(args.path) ? { path: args.path, external: true } : undefined,
				);
			},
		},
	],
});
await cp("/src/packages/backend/skills", join(destination, "app/skills"), { recursive: true });
await build({
	entryPoints: ["packages/backend/src/remote/install/installer.ts"],
	outfile: join(destination, "installer.mjs"),
	bundle: true,
	format: "esm",
	platform: "node",
	target: "node24",
});
// Patch-package already ran during npm ci; do not rerun root lifecycle scripts after removing dev tools.
await run("npm", ["prune", "--omit=dev", "--ignore-scripts"]);
const pi = (await run("npm", ["ls", "@earendil-works/pi-coding-agent", "--all", "--parseable"], { capture: true }))
	.trim()
	.split("\n")
	.filter((p) => p.endsWith("/node_modules/@earendil-works/pi-coding-agent"));
if (new Set(await Promise.all(pi.map((p) => realpath(p)))).size !== 1)
	throw new Error("Expected exactly one pi-coding-agent installation");
const dependencies = (
	await run("npm", ["ls", "--workspace", "@argon/backend", "--omit=dev", "--all", "--parseable"], { capture: true })
)
	.trim()
	.split("\n");
// Keep npm's nested dependency layout. Workspace TS is compiled; workspace symlinks are not runtime dependencies.
for (const dependency of new Set(dependencies)) {
	if (!dependency.includes("/node_modules/") || (await lstat(dependency)).isSymbolicLink()) {
		if (dependency.includes("/node_modules/") && !(await realpath(dependency)).startsWith("/src/packages/"))
			throw new Error(`Required dependency is a symlink: ${dependency}`);
		continue;
	}
	let rel = relative("/src/node_modules", dependency);
	if (rel.startsWith("../")) {
		rel = relative("/src/packages/backend/node_modules", dependency);
		if (rel.startsWith("../")) throw new Error(`Unexpected dependency layout: ${dependency}`);
	}
	const target = join(destination, "app/node_modules", rel);
	await mkdir(dirname(target), { recursive: true });
	await cp(dependency, target, { recursive: true, dereference: false });
}
async function walk(directory, action) {
	for (const name of await readdir(directory)) {
		const path = join(directory, name);
		const info = await lstat(path);
		if (name === ".bin") {
			await rm(path, { recursive: true, force: true });
			continue;
		}
		if (info.isSymbolicLink()) throw new Error(`Package requires forbidden symlink: ${path}`);
		if (info.isDirectory()) await walk(path, action);
		else if (info.isFile() && info.nlink === 1) await action(path, info);
		else throw new Error(`Forbidden package entry: ${path}`);
	}
}
await walk(destination, async () => {});
async function digest(path) {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}
async function download(url, path) {
	const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
	if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
	await writeFile(`${path}.part`, Buffer.from(await response.arrayBuffer()));
	const { rename } = await import("node:fs/promises");
	await rename(`${path}.part`, path);
}
const nodeFile = `node-v${NODE_VERSION}-linux-${arch}.tar.gz`;
const base = `https://nodejs.org/dist/v${NODE_VERSION}`;
const checksums = `/cache/node-v${NODE_VERSION}-SHASUMS256.txt`;
if (!(await stat(checksums).catch(() => undefined))) await download(`${base}/SHASUMS256.txt`, checksums);
const checksum = (await readFile(checksums, "utf8"))
	.split("\n")
	.find((line) => line.endsWith(`  ${nodeFile}`))
	?.split(" ")[0];
if (!/^[a-f0-9]{64}$/.test(checksum ?? "")) throw new Error("Official Node checksum missing");
const nodeArchive = `/cache/${nodeFile}`;
if (!(await stat(nodeArchive).catch(() => undefined))) await download(`${base}/${nodeFile}`, nodeArchive);
if ((await digest(nodeArchive)) !== checksum) {
	await rm(nodeArchive);
	throw new Error("Node checksum mismatch");
}
await run("tar", ["-xzf", nodeArchive, "-C", "/tmp", `node-v${NODE_VERSION}-linux-${arch}/bin/node`]);
await copyFile(`/tmp/node-v${NODE_VERSION}-linux-${arch}/bin/node`, join(destination, "node/bin/node"));
await chmod(join(destination, "node/bin/node"), 0o755);
for (const tool of ["rg", "fd"]) {
	const entry = searchManifest[tool][`linux-${arch}`];
	const source = mirror === "npmmirror" ? "npmmirror" : "github";
	const asset = entry?.sources[source];
	if (!asset || !/^[a-f0-9]{64}$/.test(asset.sha256 ?? "")) throw new Error(`No verified ${tool} for linux-${arch}`);
	const binary = `/cache/${tool}-linux-${arch}-${asset.sha256}`;
	if (!(await stat(binary).catch(() => undefined))) {
		const archive = `${binary}.archive`;
		await rm(archive, { force: true });
		await transfer.downloadTool(source === "github" ? transfer.mirrorUrl(asset.url, mirror) : asset.url, archive);
		await transfer.extractTool(archive, new URL(asset.url).pathname, tool, binary);
		await rm(archive);
	}
	if ((await transfer.fileHash(binary)) !== asset.sha256) {
		await rm(binary);
		throw new Error(`${tool}: checksum mismatch`);
	}
	await copyFile(binary, join(destination, "tools", tool));
	await chmod(join(destination, "tools", tool), 0o755);
}
// Packages such as pi-tui ship prebuilt native modules for every platform. Keep only ELF files for
// the target machine: the others can never load here, and objdump cannot read Mach-O / PE files.
const elfMachine = arch === "arm64" ? 0xb7 : 0x3e;
let pruned = 0;
await walk(join(destination, "app"), async (path) => {
	if (!path.endsWith(".node")) return;
	const handle = await open(path, "r");
	const header = Buffer.alloc(20);
	await handle.read(header, 0, 20, 0);
	await handle.close();
	const elf = header.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
	if (elf && header.readUInt16LE(18) === elfMachine) return;
	await rm(path);
	pruned++;
});
console.error(`pruned ${pruned} native modules for other platforms`);
// Fail the build if npm omitted the optional PTY platform package or pruning removed its binary.
// Load from the copied runtime tree, so this also verifies the dependency-copy traversal.
await run(join(destination, "node/bin/node"), [
	"--input-type=module",
	"-e",
	`import { createRequire } from "node:module"; const require = createRequire(${JSON.stringify(join(destination, "app/main.mjs"))}); const pty = require("@lydell/node-pty"); if (typeof pty.spawn !== "function") throw new Error("Missing PTY runtime");`,
]);
let glibc = [0, 0];
await walk(destination, async (path) => {
	if (!path.endsWith(".node") && path !== join(destination, "node/bin/node")) return;
	const symbols = await run("objdump", ["-T", path], { capture: true });
	for (const match of symbols.matchAll(/GLIBC_(\d+)\.(\d+)(?:\.(\d+))?/g)) {
		const candidate = match.slice(1).map((v) => Number(v ?? 0));
		if (candidate[0] > glibc[0] || (candidate[0] === glibc[0] && candidate[1] > glibc[1])) glibc = candidate;
	}
});
if (glibc[0] === 0) throw new Error("No GLIBC symbols found");
const glibcMin = `${glibc[0]}.${glibc[1]}`;
if (!args["--allow-glibc"] && (glibc[0] > 2 || (glibc[0] === 2 && glibc[1] > 28)))
	throw new Error(`glibcMin ${glibcMin} exceeds 2.28 (use --allow-glibc to override)`);
await writeFile(
	join(destination, "bin/argon"),
	'#!/bin/sh\nset -eu\ndir=$(CDPATH= cd -P -- "$(dirname -- "$0")/.." && pwd -P)\nexport ARGON_BUNDLED_TOOLS="$dir/tools"\nexec "$dir/node/bin/node" "$dir/app/main.mjs" "$@"\n',
	{ mode: 0o755 },
);
const metadata = {
	version,
	platform: "linux",
	arch,
	nodeVersion: NODE_VERSION,
	glibcMin,
	gitCommit: process.env.ARGON_GIT_COMMIT,
	builtAt: new Date().toISOString(),
};
await writeFile(join(destination, "BUILD.json"), `${JSON.stringify(metadata, null, 2)}\n`);
await walk(destination, async (path, info) => {
	await chmod(path, info.mode & 0o111 ? 0o755 : 0o644);
});
const file = `argon-runtime-${version}-linux-${arch}.tar.gz`;
await run("tar", [
	"--sort=name",
	"--format=pax",
	"--pax-option=delete=atime,delete=ctime",
	"--mtime=@0",
	"--owner=0",
	"--group=0",
	"--numeric-owner",
	"-czf",
	`/out/${file}`,
	"-C",
	"/tmp/runtime",
	top,
]);
// The manifest script reads metadata directly from BUILD.json inside each artifact, never a sidecar.
console.error(JSON.stringify({ file, size: (await stat(`/out/${file}`)).size, glibcMin }));
