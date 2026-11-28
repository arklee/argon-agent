import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tsImport } from "tsx/esm/api";
import { options, run, version } from "./common.mjs";

const { artifactFile, MANIFEST_FILE, SIGNATURE_FILE, signManifest, verifyManifest, publicKeyOf } = await tsImport(
	"../../packages/backend/src/remote/install/manifest.ts",
	import.meta.url,
);
const { PROTOCOL_VERSION, MIN_PROTOCOL_VERSION } = await tsImport(
	"../../packages/shared/src/protocol.ts",
	import.meta.url,
);
const args = options(process.argv.slice(2), ["--dist", "--key"]);
const dist = resolve(args["--dist"] ?? "dist/runtime");
const key = args["--key"] ? await readFile(args["--key"], "utf8") : process.env.ARGON_RUNTIME_SIGNING_KEY;
const artifacts = [];
for (const file of (await readdir(dist)).sort()) {
	if (!file.startsWith("argon-runtime-") || !file.endsWith(".tar.gz")) continue;
	const arch = file.endsWith("-linux-x64.tar.gz") ? "x64" : file.endsWith("-linux-arm64.tar.gz") ? "arm64" : undefined;
	if (!arch || file !== artifactFile(version, arch)) throw new Error(`Unexpected runtime artifact: ${file}`);
	const path = join(dist, file);
	const metadata = JSON.parse(await run("tar", ["-xOzf", path, `argon-${version}/BUILD.json`], { capture: true }));
	if (metadata.version !== version || metadata.platform !== "linux" || metadata.arch !== arch)
		throw new Error(`BUILD.json mismatch: ${file}`);
	const hash = createHash("sha256");
	let size = 0;
	for await (const chunk of createReadStream(path)) {
		hash.update(chunk);
		size += chunk.length;
	}
	artifacts.push({
		platform: "linux",
		arch,
		file,
		size,
		sha256: hash.digest("hex"),
		glibcMin: metadata.glibcMin,
		nodeVersion: metadata.nodeVersion,
	});
}
if (!artifacts.length) throw new Error("No runtime artifacts found");
const data = Buffer.from(
	`${JSON.stringify({ schema: 1, version, protocolVersion: PROTOCOL_VERSION, minProtocolVersion: MIN_PROTOCOL_VERSION, artifacts }, null, 2)}\n`,
);
await writeFile(join(dist, MANIFEST_FILE), data);
if (key) {
	const signature = signManifest(data, key);
	verifyManifest(data, signature, [publicKeyOf(key)]);
	await writeFile(join(dist, SIGNATURE_FILE), `${signature}\n`);
} else {
	const { rm } = await import("node:fs/promises");
	await rm(join(dist, SIGNATURE_FILE), { force: true });
	console.error("WARNING: ARGON_RUNTIME_SIGNING_KEY is absent; manifest is unsigned and desktops will reject it.");
}
console.error(`Manifest: ${artifacts.length} artifact(s), ${key ? "signed" : "UNSIGNED"}`);
