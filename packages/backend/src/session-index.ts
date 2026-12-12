/** In-memory index of pi's project session files. A list still checks metadata, not every file's contents. */
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import type { FileEntry, SessionInfo } from "@earendil-works/pi-coding-agent";

type IndexedSession = Pick<
	SessionInfo,
	"path" | "id" | "cwd" | "name" | "created" | "modified" | "messageCount" | "firstMessage"
> & {
	lastPromptAt?: number;
};

interface CachedFile {
	size: number;
	mtimeMs: number;
	ctimeMs: number;
	ino: number;
	info: IndexedSession | undefined;
}

/** Only retain the fields Argon lists, never the concatenation of every message (pi's allMessagesText). */
export async function readSessionSummary(path: string, mtimeMs: number): Promise<IndexedSession | undefined> {
	const stream = createReadStream(path, { encoding: "utf8" });
	let info: IndexedSession | undefined;
	let lastActivity = 0;
	try {
		for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
			if (!line.trim()) continue;
			let entry: FileEntry;
			try {
				entry = JSON.parse(line);
			} catch {
				// A session can be read in the middle of a write. The next size change triggers a rescan.
				continue;
			}
			if (!entry) continue;
			if (!info) {
				if (entry.type !== "session" || typeof entry.id !== "string") return undefined;
				const created = new Date(entry.timestamp);
				info = {
					path,
					id: entry.id,
					cwd: typeof entry.cwd === "string" ? entry.cwd : "",
					created,
					modified: Number.isFinite(created.getTime()) ? created : new Date(mtimeMs),
					messageCount: 0,
					firstMessage: "",
				};
			} else if (entry.type === "session_info") {
				info.name = typeof entry.name === "string" ? entry.name.trim() || undefined : undefined;
			} else if (entry.type === "message") {
				info.messageCount++;
				const message = entry.message;
				if (message?.role !== "user" && message?.role !== "assistant") continue;
				const at = typeof message.timestamp === "number" ? message.timestamp : Date.parse(entry.timestamp);
				if (Number.isFinite(at) && at > 0) {
					// Activity is a maximum; sidebar recency follows the last user entry in file order.
					if ("content" in message) lastActivity = Math.max(lastActivity, at);
					if (message.role === "user") info.lastPromptAt = at;
				}
				if (message.role === "user" && !info.firstMessage) {
					const { content } = message;
					if (typeof content === "string") info.firstMessage = content;
					else if (Array.isArray(content)) {
						info.firstMessage = content.flatMap((block) => (block?.type === "text" ? [block.text] : [])).join(" ");
					}
				}
			}
		}
	} finally {
		stream.destroy();
	}
	if (!info) return undefined;
	if (lastActivity) info.modified = new Date(lastActivity);
	info.firstMessage ||= "(no messages)";
	return info;
}

/** Bound open files and pending filesystem requests even for thousands of sessions. */
async function forEachLimited<T>(items: T[], visit: (item: T) => Promise<void>): Promise<void> {
	let next = 0;
	async function worker() {
		while (next < items.length) await visit(items[next++]!);
	}
	await Promise.all(Array.from({ length: Math.min(16, items.length) }, worker));
}

interface Scan {
	files: Map<string, CachedFile>;
	infos: IndexedSession[];
	incomplete: boolean;
}

export class SessionIndex {
	private files = new Map<string, CachedFile>();
	private infos?: IndexedSession[];
	private inflight?: Promise<Scan>;

	constructor(
		private readonly sessionsDir: string,
		private readonly readSummary = readSessionSummary,
	) {}

	invalidate(path?: string): void {
		if (path) this.files.delete(path);
		else this.files.clear();
		this.infos = undefined;
		this.inflight = undefined;
	}

	async list({ forCleanup = false } = {}): Promise<IndexedSession[]> {
		// Cleanup must check for new references even if a scan started before the deletion.
		const scan = !forCleanup && this.inflight ? this.inflight : this.scan();
		this.inflight = scan;
		try {
			const result = await scan;
			// A scan invalidated in flight must not restore an older snapshot.
			if (this.inflight === scan) {
				this.files = result.files;
				this.infos = result.infos;
			}
			if (forCleanup && result.incomplete) throw new Error("Cannot safely clean up with an incomplete session index");
			return result.infos;
		} finally {
			if (this.inflight === scan) this.inflight = undefined;
		}
	}

	private async scan(): Promise<Scan> {
		const previous = this.files;
		const previousInfos = this.infos;
		const files = new Map<string, CachedFile>();
		let changed = false;
		let incomplete = false;
		const failed = (error: unknown) => {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") incomplete = true;
		};
		// Match SessionManager.listAll(): one level of project directories (including links).
		// The recursive uploads GC walk also sees nested files that must not become deletable sessions.
		const projects = await readdir(this.sessionsDir, { withFileTypes: true }).catch((error) => {
			failed(error);
			return [];
		});
		const paths: string[] = [];
		await forEachLimited(projects, async (project) => {
			if (!project.isDirectory() && !project.isSymbolicLink()) return;
			const dir = join(this.sessionsDir, project.name);
			try {
				for (const name of await readdir(dir)) if (name.endsWith(".jsonl")) paths.push(join(dir, name));
			} catch (error) {
				failed(error);
			}
		});
		await forEachLimited(paths, async (path) => {
			try {
				const stats = await stat(path);
				if (!stats.isFile()) return;
				const { size, mtimeMs, ctimeMs, ino } = stats;
				const cached = previous.get(path);
				if (
					cached &&
					cached.size === size &&
					cached.mtimeMs === mtimeMs &&
					cached.ctimeMs === ctimeMs &&
					cached.ino === ino
				) {
					files.set(path, cached);
				} else {
					changed = true;
					const info = await this.readSummary(path, mtimeMs);
					files.set(path, { size, mtimeMs, ctimeMs, ino, info });
				}
			} catch (error) {
				failed(error);
			}
		});
		// No additions or updates, and no paths disappeared: avoid sorting the same list again.
		if (!changed && files.size === previous.size && previousInfos) {
			return { files: previous, infos: previousInfos, incomplete };
		}
		const infos = [...files.values()]
			.flatMap(({ info }) => (info ? [info] : []))
			.sort(
				(a, b) =>
					b.modified.getTime() - a.modified.getTime() ||
					files.get(b.path)!.mtimeMs - files.get(a.path)!.mtimeMs ||
					basename(b.path).localeCompare(basename(a.path)) ||
					a.path.localeCompare(b.path),
			);
		return { files, infos, incomplete };
	}
}
