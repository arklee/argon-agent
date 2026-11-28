import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const NODE_VERSION = "24.11.1";
export const version = JSON.parse(
	await readFile(new URL("../../packages/desktop/package.json", import.meta.url), "utf8"),
).version;
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error("Invalid desktop version");
export function options(args, allowed) {
	const result = {};
	while (args.length) {
		const key = args.shift();
		if (!allowed.includes(key) || key in result) throw new Error(`Unknown/duplicate argument: ${key}`);
		if (key === "--allow-glibc") result[key] = true;
		else {
			const value = args.shift();
			if (!value || value.startsWith("--")) throw new Error(`Missing value: ${key}`);
			result[key] = value;
		}
	}
	return result;
}
export function platform(arch) {
	if (!["x64", "arm64"].includes(arch)) throw new Error("--arch must be x64 or arm64");
	return `linux/${arch === "x64" ? "amd64" : "arm64"}`;
}
export async function run(command, args, { capture = false, input, ...options } = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			cwd: root,
			stdio: [input === undefined ? "ignore" : "pipe", capture ? "pipe" : "inherit", "inherit"],
			...options,
		});
		const chunks = [];
		child.stdout?.on("data", (chunk) => chunks.push(chunk));
		child.once("error", reject);
		child.once("close", (code) =>
			code === 0 ? resolve(Buffer.concat(chunks).toString()) : reject(new Error(`${command} exited ${code}`)),
		);
		if (input !== undefined) {
			child.stdin.on("error", reject);
			child.stdin.end(input);
		}
	});
}
