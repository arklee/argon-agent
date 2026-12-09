import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import type { SearchMatch } from "@argon/shared";
import { RequestError } from "./request-error.ts";

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 500;
const MAX_SNIPPET_CHARS = 240;

function findRg(agentDir: string): string | undefined {
	const name = process.platform === "win32" ? "rg.exe" : "rg";
	const dirs = [join(agentDir, "bin"), process.env.ARGON_BUNDLED_TOOLS, ...(process.env.PATH ?? "").split(delimiter)];
	return dirs
		.filter((dir): dir is string => !!dir)
		.map((dir) => join(dir.replace(/^"(.*)"$/, "$1"), name))
		.find(existsSync);
}

function expandRoot(root: string): string {
	const trimmed = root.trim();
	if (trimmed === "~") return homedir();
	if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return join(homedir(), trimmed.slice(2));
	if (!isAbsolute(trimmed)) throw new RequestError("bad_request", "root must be an absolute path");
	return resolve(trimmed);
}

export async function searchFiles(
	agentDir: string,
	params: { root: string; query: string; caseSensitive?: boolean; regex?: boolean; limit?: number },
): Promise<{ matches: SearchMatch[]; truncated: boolean }> {
	const query = params.query;
	if (!query?.trim()) {
		throw new RequestError("bad_request", "query must not be empty");
	}
	const root = expandRoot(params.root);
	try {
		const info = await stat(root);
		if (!info.isDirectory()) throw new RequestError("bad_request", "root must be a directory");
	} catch (error) {
		if (error instanceof RequestError) throw error;
		throw new RequestError("not_found", `Directory not found: ${root}`);
	}

	const rg = findRg(agentDir);
	if (!rg) {
		throw new RequestError("internal", "ripgrep (rg) is not available on this backend");
	}

	const limit = Math.max(1, Math.min(MAX_LIMIT, params.limit ?? DEFAULT_LIMIT));
	const args = ["--vimgrep", "--no-heading", "--color=never", "--glob", "!.git"];
	if (!params.regex) args.push("--fixed-strings");
	if (!params.caseSensitive) args.push("--ignore-case");
	args.push("--", query, ".");

	const child = spawn(rg, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
	let stderr = "";
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});

	const done = new Promise<number | null>((resolveDone, reject) => {
		child.once("error", reject);
		child.once("close", resolveDone);
	});

	const matches: SearchMatch[] = [];
	let truncated = false;
	for await (const rawLine of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
		const m = /^(.+?):(\d+):(\d+):(.*)$/.exec(rawLine);
		if (!m) continue;
		if (matches.length >= limit) {
			truncated = true;
			child.kill();
			break;
		}
		const rel = m[1]!
			.replace(/^\.[\\/]/, "")
			.split(sep)
			.join("/");
		const line = Number(m[2]);
		const column = Number(m[3]);
		const text = m[4]!.length > MAX_SNIPPET_CHARS ? `${m[4]!.slice(0, MAX_SNIPPET_CHARS)}…` : m[4]!;
		matches.push({ path: rel, line, column, text });
	}

	const code = await done;
	if (!truncated && code !== 0 && code !== 1) {
		throw new RequestError("bad_request", stderr.trim() || `rg exited with code ${code}`);
	}
	return { matches, truncated };
}
