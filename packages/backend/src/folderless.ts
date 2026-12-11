/**
 * Directories of folderless sessions (decisions D53, docs/folderless.md): one per session, made by the backend
 * under a root directory and listed in a manifest ($ARGON_HOME/folderless.json). The manifest is the only
 * thing that makes a directory folderless: nothing is ever deleted that the backend did not make itself.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { lstat, mkdir, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { createLogger } from "./log.ts";
import { RequestError } from "./request-error.ts";

const log = createLogger("folderless");

interface ManifestEntry {
	/** The root the directory was made under (realpath at the time); deletion stays inside it. */
	root: string;
	createdAt: number;
}

interface Manifest {
	dirs: Record<string, ManifestEntry>;
}

export interface FolderlessOptions {
	argonHome: string;
	/** The configured root (`ArgonSettings.folderlessRoot`); empty or undefined: the default. */
	configuredRoot: () => string | undefined;
	/** Where the desktop says the user's documents live (ARGON_DOCUMENTS_DIR). */
	documentsDir?: string;
	/** Directories of the user's projects; never deleted, nor their ancestors. */
	projects: () => Promise<string[]>;
	home?: string;
	now?: () => Date;
}

export interface FolderlessInfo {
	dir: string;
	files: number;
	bytes: number;
	truncated?: true;
}

/** Directories younger than this are never swept as orphans: a session may be starting in them. */
export const ORPHAN_AGE_MS = 24 * 60 * 60 * 1000;
const COUNT_LIMIT = 10_000;
const COUNT_TIME_MS = 2_000;

function canonical(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/** `child` is strictly below `parent` (both canonical). */
export function isStrictlyInside(parent: string, child: string): boolean {
	const rel = relative(parent, child);
	return rel !== "" && rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel);
}

function isSameOrAncestor(path: string, of: string): boolean {
	return path === of || isStrictlyInside(path, of);
}

/**
 * Why `root` cannot hold folderless directories, or undefined when it can. `argonHome` is checked only when
 * configuring a root: the legacy shared directory lived directly in it.
 */
export function folderlessRootProblem(
	root: string,
	context: { home: string; projects: readonly string[]; argonHome?: string },
): string | undefined {
	if (!isAbsolute(root)) return "must be an absolute path";
	const path = canonical(root);
	if (parse(path).root === path) return "cannot be a filesystem root";
	if (isSameOrAncestor(path, canonical(context.home))) return "cannot be the home directory or contain it";
	if (context.argonHome && isSameOrAncestor(path, canonical(context.argonHome)))
		return "cannot be the Argon data directory or contain it";
	const project = context.projects.find((project) => isSameOrAncestor(path, canonical(project)));
	if (project) return `cannot be a project directory or contain one (${project})`;
	return undefined;
}

/** `<documents>/Argon` when there is a documents directory (e.g. not on a server), else `$ARGON_HOME/workspaces`. */
export function defaultFolderlessRoot(argonHome: string, documentsDir?: string, home: string = homedir()): string {
	const documents = documentsDir || join(home, "Documents");
	return existsSync(documents) ? join(documents, "Argon") : join(argonHome, "workspaces");
}

function pad(value: number): string {
	return String(value).padStart(2, "0");
}

export class FolderlessDirs {
	private manifest: Manifest = { dirs: {} };
	private writing: Promise<void> = Promise.resolve();
	private readonly home: string;
	private readonly now: () => Date;

	constructor(private readonly options: FolderlessOptions) {
		this.home = options.home ?? homedir();
		this.now = options.now ?? (() => new Date());
	}

	private get manifestPath(): string {
		return join(this.options.argonHome, "folderless.json");
	}

	get legacyDir(): string {
		return join(this.options.argonHome, "scratch");
	}

	/** Read the manifest; register the legacy shared directory ($ARGON_HOME/scratch) of older versions. */
	async load(): Promise<void> {
		try {
			const data = JSON.parse(readFileSync(this.manifestPath, "utf8")) as Partial<Manifest>;
			const dirs: Record<string, ManifestEntry> = {};
			for (const [dir, entry] of Object.entries(data.dirs ?? {})) {
				if (typeof entry?.root === "string" && typeof entry.createdAt === "number") dirs[dir] = entry;
			}
			this.manifest = { dirs };
		} catch {
			this.manifest = { dirs: {} };
		}
		if (existsSync(this.legacyDir)) {
			const dir = canonical(this.legacyDir);
			if (!this.manifest.dirs[dir]) {
				this.manifest.dirs[dir] = { root: canonical(this.options.argonHome), createdAt: this.now().getTime() };
				await this.save();
			}
		}
	}

	defaultRoot(): string {
		return defaultFolderlessRoot(this.options.argonHome, this.options.documentsDir, this.home);
	}

	root(): string {
		const configured = this.options.configuredRoot()?.trim();
		return configured ? resolve(configured) : this.defaultRoot();
	}

	/** Why `root` cannot be configured as the folderless root, or undefined. */
	async rootProblem(root: string): Promise<string | undefined> {
		return folderlessRootProblem(root, {
			home: this.home,
			argonHome: this.options.argonHome,
			projects: await this.options.projects(),
		});
	}

	has(cwd: string | undefined): boolean {
		return Boolean(cwd && this.manifest.dirs[canonical(cwd)]);
	}

	/** Make and register a new session directory: `<root>/<YYYY-MM-DD>/<HHmm>[-n]`. Returns its real path. */
	async create(): Promise<string> {
		const root = this.root();
		const problem = await this.rootProblem(root);
		if (problem) throw new RequestError("bad_request", `Folderless root ${root} ${problem}`);
		const now = this.now();
		const day = join(root, `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`);
		await mkdir(day, { recursive: true });
		const base = `${pad(now.getHours())}${pad(now.getMinutes())}`;
		for (let n = 1; ; n++) {
			const candidate = join(day, n === 1 ? base : `${base}-${n}`);
			try {
				// Without `recursive`, mkdir fails on an existing name: it reserves the name atomically.
				await mkdir(candidate);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST" && n < 1000) continue;
				throw error;
			}
			const dir = canonical(candidate);
			this.manifest.dirs[dir] = { root: canonical(root), createdAt: now.getTime() };
			await this.save();
			return dir;
		}
	}

	/** Count files and bytes under a directory without following links; stops at a limit. */
	async info(dir: string): Promise<FolderlessInfo> {
		const result: FolderlessInfo = { dir: canonical(dir), files: 0, bytes: 0 };
		const deadline = Date.now() + COUNT_TIME_MS;
		const queue = [result.dir];
		while (queue.length) {
			const current = queue.pop() as string;
			let entries: string[];
			try {
				entries = await readdir(current);
			} catch {
				continue;
			}
			for (const name of entries) {
				if (result.files >= COUNT_LIMIT || Date.now() > deadline) {
					result.truncated = true;
					return result;
				}
				const path = join(current, name);
				const info = await lstat(path).catch(() => undefined);
				if (!info) continue;
				if (info.isDirectory()) queue.push(path);
				else {
					result.files++;
					result.bytes += info.size;
				}
			}
		}
		return result;
	}

	/**
	 * Delete a registered directory after checking it is safe to: registered, strictly inside the root it was
	 * made under, and no project's directory or ancestor. With `onlyIfEmpty`, a directory with anything in it
	 * stays (and stays registered). Returns whether it was deleted.
	 */
	async remove(dir: string, options: { onlyIfEmpty?: boolean } = {}): Promise<boolean> {
		const key = canonical(dir);
		const entry = this.manifest.dirs[key];
		if (!entry) return false;
		if (!existsSync(key)) {
			await this.forget(key);
			return false;
		}
		const problem = await this.removalProblem(key, entry);
		if (problem) {
			log.warn(`Not deleting folderless directory ${key}: ${problem}`);
			return false;
		}
		if (options.onlyIfEmpty) {
			if ((await readdir(key)).length) return false;
			await rmdir(key);
		} else {
			// fs.rm removes symbolic links themselves; it never follows them.
			await rm(key, { recursive: true });
		}
		await this.forget(key);
		// The date directory goes too once empty (never the root itself).
		const parent = dirname(key);
		if (isStrictlyInside(entry.root, parent)) await rmdir(parent).catch(() => undefined);
		return true;
	}

	private async removalProblem(dir: string, entry: ManifestEntry): Promise<string | undefined> {
		if (canonical(dir) !== dir) return "its path resolves elsewhere";
		const info = await lstat(dir);
		if (!info.isDirectory()) return "not a directory";
		const root = canonical(entry.root);
		const rootProblem = folderlessRootProblem(root, { home: this.home, projects: [] });
		if (rootProblem) return `its root ${root} ${rootProblem}`;
		if (!isStrictlyInside(root, dir)) return `not inside its root ${root}`;
		const project = (await this.options.projects()).find((project) => isSameOrAncestor(dir, canonical(project)));
		if (project) return `it is or contains the project ${project}`;
		return undefined;
	}

	/**
	 * Delete registered directories no session uses (`referenced`: session cwds) that have not changed for a day:
	 * left by failed starts, crashes, or session files deleted outside Argon. Missing ones are unregistered.
	 */
	async sweep(referenced: Iterable<string>): Promise<void> {
		const used = new Set([...referenced].map(canonical));
		const cutoff = this.now().getTime() - ORPHAN_AGE_MS;
		for (const dir of Object.keys(this.manifest.dirs)) {
			if (used.has(dir)) continue;
			const info = await stat(dir).catch(() => undefined);
			if (!info) {
				await this.forget(dir);
				continue;
			}
			if (info.mtimeMs > cutoff) continue;
			await this.remove(dir).catch((error) => log.warn(`Folderless sweep: ${dir}`, error));
		}
	}

	private async forget(dir: string): Promise<void> {
		if (!this.manifest.dirs[dir]) return;
		delete this.manifest.dirs[dir];
		await this.save();
	}

	private save(): Promise<void> {
		const next = this.writing.then(async () => {
			const temp = `${this.manifestPath}.${process.pid}.tmp`;
			await writeFile(temp, `${JSON.stringify(this.manifest, null, 2)}\n`, { mode: 0o600 });
			await rename(temp, this.manifestPath);
		});
		this.writing = next.catch(() => undefined);
		return next;
	}
}
