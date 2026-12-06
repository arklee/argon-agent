import { spawnSync } from "node:child_process";

const script =
	process.platform === "linux" ? ["scripts/dist-linux.mjs"] : ["../../node_modules/electron-builder/cli.js"];
const result = spawnSync(process.execPath, [...script, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(result.status ?? 1);
