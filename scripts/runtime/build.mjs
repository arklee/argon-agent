import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { options, platform, root, run } from "./common.mjs";

const args = options(process.argv.slice(2), ["--arch", "--out", "--allow-glibc"]);
const arch = args["--arch"];
const target = platform(arch);
await run("docker", ["version"]);
const out = resolve(args["--out"] ?? join(root, "dist/runtime"));
const cache = join(out, ".cache");
await mkdir(out, { recursive: true });
await mkdir(cache, { recursive: true });
const source = await mkdtemp(join(tmpdir(), "argon-runtime-source-"));
const start = performance.now();
try {
	// Include new, uncommitted source too; ignored files (node_modules, outputs, credentials) never enter Docker.
	const files = (await run("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { capture: true }))
		.split("\0")
		.filter(Boolean);
	for (const file of new Set(files)) {
		if (!/^(packages\/|scripts\/runtime\/|patches\/|package(?:-lock)?\.json$|tsconfig[^/]*\.json$)/.test(file))
			continue;
		if (file.split("/").includes("node_modules")) throw new Error("Tracked node_modules is forbidden");
		await mkdir(dirname(join(source, file)), { recursive: true });
		await cp(join(root, file), join(source, file), { recursive: true, dereference: false });
	}
	const commit = (await run("git", ["rev-parse", "HEAD"], { capture: true })).trim();
	await run("docker", [
		"run",
		"--rm",
		// Match the checkout owner so npm's bind-mounted files remain removable on Linux CI.
		"--user",
		`${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
		"--platform",
		target,
		"-v",
		`${source}:/src`,
		"-v",
		`${out}:/out`,
		"-v",
		`${cache}:/cache`,
		"-w",
		"/src",
		"-e",
		"ELECTRON_SKIP_BINARY_DOWNLOAD=1",
		"-e",
		"HOME=/tmp/argon-build-home",
		"-e",
		`ARGON_GIT_COMMIT=${commit}`,
		...(process.env.ARGON_TOOLS_MIRROR ? ["-e", `ARGON_TOOLS_MIRROR=${process.env.ARGON_TOOLS_MIRROR}`] : []),
		"node:24-bookworm",
		"sh",
		"-ec",
		'npm ci >&2\nexec node scripts/runtime/build-container.mjs "$@"',
		"runtime-build",
		"--arch",
		arch,
		...(args["--allow-glibc"] ? ["--allow-glibc"] : []),
	]);
	console.error(`Runtime build: ${Math.round(performance.now() - start)} ms; artifacts in ${out}`);
} finally {
	await rm(source, { recursive: true, force: true });
}
