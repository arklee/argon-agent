import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "argon-linux-build-"));
try {
	const build = JSON.parse(readFileSync("package.json", "utf8")).build;
	// Keep the AppImage's unpacked directory last for the packaged desktop smoke test.
	for (const [target, kind] of [
		["deb", "deb"],
		["pacman", "pacman"],
		["AppImage", "appimage"],
	]) {
		const config = join(dir, `${kind}.json`);
		writeFileSync(
			config,
			JSON.stringify({ ...build, extraResources: kind === "appimage" ? build.extraResources : [] }),
		);
		const args = [
			"../../node_modules/electron-builder/cli.js",
			"--config",
			config,
			"--linux",
			target,
			"--x64",
			`-c.extraMetadata.argonLinuxPackage=${kind}`,
			...process.argv.slice(2),
		];
		const result = spawnSync(process.execPath, args, { stdio: "inherit" });
		if (result.status !== 0) process.exitCode = result.status ?? 1;
		if (process.exitCode) break;
	}
} finally {
	rmSync(dir, { recursive: true, force: true });
}
