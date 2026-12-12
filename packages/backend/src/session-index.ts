/** In-memory index of pi's project session files. A list still checks metadata, not every file's contents. */
import type { Stats } from "node:fs";
import { type FileHandle, open, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { FileEntry, SessionInfo } from "@earendil-works/pi-coding-agent";

export const MAX_FIRST_MESSAGE = 2000;

export function capFirstMessage(text: string): string {
	if (text.length <= MAX_FIRST_MESSAGE) return text;
	const end = text.codePointAt(MAX_FIRST_MESSAGE - 1)! > 0xffff ? MAX_FIRST_MESSAGE - 1 : MAX_FIRST_MESSAGE;
	// A sliced string can keep the entire prompt alive in V8. Copy just the retained UTF-16 units.
	return Buffer.from(text.slice(0, end), "utf16le").toString("utf16le");
}

type IndexedSession = Pick<
	SessionInfo,
	"path" | "id" | "cwd" | "name" | "created" | "modified" | "messageCount" | "firstMessage"
> & {
	lastPromptAt?: number;
};

interface SummaryState {
	header?: { id: string; cwd: string; created: number };
	name?: string;
	messageCount: number;
	firstMessage: string;
	lastPromptAt?: number;
	lastActivity: number;
}

interface Checkpoint {
	offset: number;
	head: Buffer;
	tail: Buffer;
	summary: SummaryState;
}

interface FileSummary {
	info?: IndexedSession;
	checkpoint?: Checkpoint;
}

type CachedFile = FileSummary & Pick<Stats, "size" | "mtimeMs" | "ctimeMs" | "ino">;

/** Returns false only when the first parsed entry rules out a session. */
function applyLine(state: SummaryState, bytes: Buffer): boolean {
	const line = bytes.toString("utf8");
	if (!line.trim()) return true;
	let entry: FileEntry;
	try {
		entry = JSON.parse(line);
	} catch {
		return true;
	}
	if (!entry) return true;
	if (!state.header) {
		if (entry.type !== "session" || typeof entry.id !== "string") return false;
		state.header = {
			id: entry.id,
			cwd: typeof entry.cwd === "string" ? entry.cwd : "",
			created: new Date(entry.timestamp).getTime(),
		};
	} else if (entry.type === "session_info") {
		state.name = typeof entry.name === "string" ? entry.name.trim() || undefined : undefined;
	} else if (entry.type === "message") {
		state.messageCount++;
		const message = entry.message;
		if (message?.role !== "user" && message?.role !== "assistant") return true;
		const at = typeof message.timestamp === "number" ? message.timestamp : Date.parse(entry.timestamp);
		if (Number.isFinite(at) && at > 0) {
			// Activity is a maximum; sidebar recency follows the last user entry in file order.
			if ("content" in message) state.lastActivity = Math.max(state.lastActivity, at);
			if (message.role === "user") state.lastPromptAt = at;
		}
		if (message.role === "user" && !state.firstMessage) {
			const { content } = message;
			if (typeof content === "string") state.firstMessage = capFirstMessage(content);
			else if (Array.isArray(content)) {
				const text = content.flatMap((block) => (block?.type === "text" ? [block.text] : [])).join(" ");
				state.firstMessage = capFirstMessage(text);
			}
		}
	}
	return true;
}

const SAMPLE_SIZE = 256;
const CHUNK_SIZE = 64 * 1024;

async function matches(file: FileHandle, position: number, sample: Buffer): Promise<boolean> {
	const buffer = Buffer.allocUnsafe(sample.length);
	const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
	return bytesRead === sample.length && buffer.equals(sample);
}

/** pi can truncate and rewrite a file on the same inode, even growing past the old end. */
async function resumeFrom(file: FileHandle, stats: Pick<Stats, "size" | "ino">, previous?: CachedFile) {
	const saved = previous?.checkpoint;
	if (!saved || previous.ino !== stats.ino || stats.size <= saved.offset) return undefined;
	if (!(await matches(file, 0, saved.head))) return undefined;
	if (saved.offset > saved.head.length && !(await matches(file, saved.offset - saved.tail.length, saved.tail))) {
		return undefined;
	}
	return saved;
}

/** Read the observed byte range. An early EOF means pi truncated the file during this scan. */
async function parseSession(
	file: FileHandle,
	path: string,
	stats: Pick<Stats, "size" | "mtimeMs">,
	saved?: Checkpoint,
): Promise<FileSummary | undefined> {
	const summary: SummaryState = saved ? { ...saved.summary } : { messageCount: 0, firstMessage: "", lastActivity: 0 };
	let offset = saved?.offset ?? 0;
	let head = saved?.head ?? Buffer.alloc(0);
	let tail = saved?.tail ?? Buffer.alloc(0);
	const pending: Buffer[] = [];
	let position = offset;
	while (position < stats.size) {
		const buffer = Buffer.allocUnsafe(Math.min(CHUNK_SIZE, stats.size - position));
		const { bytesRead } = await file.read(buffer, 0, buffer.length, position);
		if (!bytesRead) return undefined;
		const chunk = buffer.subarray(0, bytesRead);
		const end = chunk.lastIndexOf(0x0a) + 1;
		if (end) {
			// Only a single unfinished line can span chunks. Split before decoding UTF-8.
			const part = chunk.subarray(0, end);
			const complete = pending.length ? Buffer.concat([...pending, part]) : part;
			pending.length = 0;
			for (let start = 0; start < complete.length; ) {
				const newline = complete.indexOf(0x0a, start);
				if (!applyLine(summary, complete.subarray(start, newline))) return {};
				start = newline + 1;
			}
			// Copy samples from the bytes we actually parsed, without retaining the read buffers.
			if (head.length < SAMPLE_SIZE) head = Buffer.concat([head, complete.subarray(0, SAMPLE_SIZE - head.length)]);
			tail =
				complete.length >= SAMPLE_SIZE
					? Buffer.from(complete.subarray(-SAMPLE_SIZE))
					: Buffer.concat([tail, complete]).subarray(-SAMPLE_SIZE);
			offset = position + end;
		}
		if (end < chunk.length) pending.push(chunk.subarray(end));
		position += bytesRead;
	}

	// A valid final entry without a newline is visible, but pi may still append to it.
	const visible = pending.length ? { ...summary } : summary;
	if (pending.length && !applyLine(visible, Buffer.concat(pending))) return {};
	const { header, lastActivity, ...fields } = visible;
	if (!header) return {};
	return {
		checkpoint: summary.header ? { offset, head, tail, summary } : undefined,
		info: {
			...fields,
			path,
			id: header.id,
			cwd: header.cwd,
			created: new Date(header.created),
			modified: new Date(lastActivity || (Number.isFinite(header.created) ? header.created : stats.mtimeMs)),
			firstMessage: fields.firstMessage || "(no messages)",
		},
	};
}

export async function readSessionFile(
	path: string,
	stats: Pick<Stats, "size" | "ino" | "mtimeMs">,
	previous?: CachedFile,
): Promise<FileSummary> {
	const file = await open(path, "r");
	try {
		const saved = await resumeFrom(file, stats, previous);
		const result = await parseSession(file, path, stats, saved);
		if (result) return result;
		// Discard all accumulated state on a racing truncation. Bound retries so cleanup can fail safely.
		const retry = await parseSession(file, path, await file.stat());
		if (!retry) throw new Error("Session file repeatedly truncated during read");
		return retry;
	} finally {
		await file.close();
	}
}

export async function readSessionSummary(path: string, mtimeMs: number): Promise<IndexedSession | undefined> {
	const { size, ino } = await stat(path);
	return (await readSessionFile(path, { size, ino, mtimeMs })).info;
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
		private readonly readSummary = readSessionFile,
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
					const result = await this.readSummary(path, stats, cached);
					files.set(path, { size, mtimeMs, ctimeMs, ino, ...result });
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
