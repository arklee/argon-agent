/**
 * Cached session listing. pi's SessionManager.listAll() parses every session file; doing that on each
 * `sessions.list` gets slow with many sessions. The cache is reused while a cheap fingerprint of the
 * session directory (file paths, sizes and mtimes) is unchanged: sessions only append to their files,
 * so any change to a session shows up in the fingerprint, whoever made it.
 */

import { open, stat } from "node:fs/promises";
import { type SessionInfo, SessionManager } from "@earendil-works/pi-coding-agent";
import { listSessionFiles } from "./uploads-gc.ts";

export class SessionIndex {
	private cached: { fingerprint: string; infos: SessionInfo[] } | undefined;
	private inflight: Promise<SessionInfo[]> | undefined;
	private readonly prompts = new Map<string, { size: number; mtimeMs: number; at: number | undefined }>();

	constructor(
		private readonly sessionsDir: string,
		private readonly listAll: () => Promise<SessionInfo[]> = () => SessionManager.listAll(),
	) {}

	/** Forget the cached listing (e.g. after deleting a file in the same millisecond it was written). */
	invalidate(): void {
		this.cached = undefined;
	}

	list(): Promise<SessionInfo[]> {
		// Concurrent callers share one scan.
		this.inflight ??= this.load().finally(() => {
			this.inflight = undefined;
		});
		return this.inflight;
	}

	/**
	 * When the user last sent a message in each of these session files (see readLastPromptAt). Cached per
	 * file by size and mtime, so only changed files are read again; files not asked for are forgotten.
	 */
	async lastPromptTimes(paths: readonly string[]): Promise<Map<string, number | undefined>> {
		const wanted = new Set(paths);
		for (const path of this.prompts.keys()) if (!wanted.has(path)) this.prompts.delete(path);
		const result = new Map<string, number | undefined>();
		const queue = [...wanted];
		const worker = async () => {
			for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
				const info = await stat(path).catch(() => undefined);
				if (!info) {
					this.prompts.delete(path);
					result.set(path, undefined);
					continue;
				}
				const cached = this.prompts.get(path);
				if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
					result.set(path, cached.at);
					continue;
				}
				const at = await readLastPromptAt(path).catch(() => undefined);
				this.prompts.set(path, { size: info.size, mtimeMs: info.mtimeMs, at });
				result.set(path, at);
			}
		};
		await Promise.all(Array.from({ length: Math.min(16, queue.length) }, worker));
		return result;
	}

	private async load(): Promise<SessionInfo[]> {
		// Fingerprint first: a file changing while pi lists makes the next call list again.
		const fingerprint = await fingerprintSessions(this.sessionsDir);
		if (this.cached?.fingerprint === fingerprint) return this.cached.infos;
		const infos = await this.listAll();
		this.cached = { fingerprint, infos };
		return infos;
	}
}

export async function fingerprintSessions(root: string): Promise<string> {
	const files = (await listSessionFiles(root).catch(() => [])).sort();
	const parts = await Promise.all(
		files.map(async (path) => {
			const info = await stat(path).catch(() => undefined);
			return info ? `${path}\0${info.size}\0${info.mtimeMs}` : "";
		}),
	);
	return parts.join("\n");
}

/**
 * The time of the last user message in a session file (epoch ms), or undefined when it has none. Session
 * files only grow by appending, in time order, so the last user line is the latest one: the file is read
 * backwards in chunks until one is found, without reading large tool outputs before it into one string.
 */
export async function readLastPromptAt(path: string, chunkSize = 64 * 1024): Promise<number | undefined> {
	const handle = await open(path, "r");
	try {
		let end = (await handle.stat()).size;
		// The bytes of the line being read, right of the current chunk (its left part not read yet).
		let pending: Buffer[] = [];
		while (end > 0) {
			const start = Math.max(0, end - chunkSize);
			const chunk = Buffer.alloc(end - start);
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, start);
			end = start;
			let stop = bytesRead;
			while (stop > 0) {
				const newline = chunk.lastIndexOf(0x0a, stop - 1);
				if (newline === -1) break;
				const at = promptTime(Buffer.concat([chunk.subarray(newline + 1, stop), ...pending]));
				if (at !== undefined) return at;
				pending = [];
				stop = newline;
			}
			pending.unshift(chunk.subarray(0, stop));
		}
		return promptTime(Buffer.concat(pending));
	} finally {
		await handle.close();
	}
}

const USER_ROLE = Buffer.from('"user"');

/** The time of one session line when it is a user message (pi's message activity time, user role only). */
function promptTime(line: Buffer): number | undefined {
	if (!line.includes(USER_ROLE)) return undefined;
	let entry: unknown;
	try {
		entry = JSON.parse(line.toString("utf8"));
	} catch {
		return undefined;
	}
	if (!entry || typeof entry !== "object") return undefined;
	const { type, message, timestamp } = entry as { type?: unknown; message?: unknown; timestamp?: unknown };
	if (type !== "message" || !message || typeof message !== "object") return undefined;
	const { role, timestamp: messageTime } = message as { role?: unknown; timestamp?: unknown };
	if (role !== "user") return undefined;
	const at =
		typeof messageTime === "number" ? messageTime : typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
	return Number.isFinite(at) && at > 0 ? at : undefined;
}
