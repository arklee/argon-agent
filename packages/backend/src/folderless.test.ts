import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FolderlessDirs, folderlessRootProblem, ORPHAN_AGE_MS } from "./folderless.ts";

let base: string;
let home: string;
let argonHome: string;
let documents: string;
let projects: string[];
let configured: string | undefined;
const now = new Date(2026, 11, 12, 9, 5);

function dirs(): FolderlessDirs {
	return new FolderlessDirs({
		argonHome,
		documentsDir: documents,
		home,
		configuredRoot: () => configured,
		projects: async () => projects,
		now: () => now,
	});
}

function manifest(): { dirs: Record<string, { root: string }> } {
	return JSON.parse(readFileSync(join(argonHome, "folderless.json"), "utf8"));
}

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "argon-folderless-")));
	home = join(base, "home");
	argonHome = join(home, ".argon");
	documents = join(home, "Documents");
	mkdirSync(argonHome, { recursive: true });
	mkdirSync(documents);
	projects = [];
	configured = undefined;
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("FolderlessDirs.create", () => {
	it("makes <root>/<date>/<HHmm> under the documents directory, then -2 for the same minute", async () => {
		const folderless = dirs();
		await folderless.load();
		const first = await folderless.create();
		const second = await folderless.create();
		expect(first).toBe(join(documents, "Argon", "2026-12-12", "0905"));
		expect(second).toBe(join(documents, "Argon", "2026-12-12", "0905-2"));
		expect(folderless.has(first)).toBe(true);
		expect(Object.keys(manifest().dirs)).toEqual([first, second]);
		// A fresh instance reads the manifest back.
		const reloaded = dirs();
		await reloaded.load();
		expect(reloaded.has(second)).toBe(true);
	});

	it("falls back to $ARGON_HOME/workspaces without a documents directory, and honours the configured root", async () => {
		rmSync(documents, { recursive: true });
		const folderless = dirs();
		expect(folderless.root()).toBe(join(argonHome, "workspaces"));
		configured = join(base, "elsewhere");
		expect(await folderless.create()).toBe(join(base, "elsewhere", "2026-12-12", "0905"));
	});

	it("refuses to make directories under a dangerous root", async () => {
		configured = home;
		await expect(dirs().create()).rejects.toThrow(/home directory/);
	});
});

describe("folderlessRootProblem", () => {
	it("rejects roots that would put user data at risk", () => {
		const context = { home, argonHome, projects: [join(base, "code", "app")] };
		expect(folderlessRootProblem("relative/path", context)).toMatch(/absolute/);
		expect(folderlessRootProblem("/", context)).toMatch(/filesystem root/);
		expect(folderlessRootProblem(home, context)).toMatch(/home/);
		expect(folderlessRootProblem(base, context)).toMatch(/home/);
		expect(folderlessRootProblem(argonHome, context)).toMatch(/Argon data/);
		expect(folderlessRootProblem(join(base, "code"), context)).toMatch(/project/);
		expect(folderlessRootProblem(join(base, "code", "app"), context)).toMatch(/project/);
		expect(folderlessRootProblem(join(documents, "Argon"), context)).toBeUndefined();
		expect(folderlessRootProblem(join(base, "code", "app", "scratch"), context)).toBeUndefined();
	});
});

describe("FolderlessDirs.remove", () => {
	it("deletes the directory and its emptied date directory, never the root", async () => {
		const folderless = dirs();
		const dir = await folderless.create();
		writeFileSync(join(dir, "index.html"), "<p>hi</p>");
		expect(await folderless.remove(dir)).toBe(true);
		expect(existsSync(dir)).toBe(false);
		expect(existsSync(join(documents, "Argon", "2026-12-12"))).toBe(false);
		expect(existsSync(join(documents, "Argon"))).toBe(true);
		expect(folderless.has(dir)).toBe(false);
	});

	it("keeps a date directory that still holds other sessions", async () => {
		const folderless = dirs();
		const first = await folderless.create();
		await folderless.create();
		await folderless.remove(first);
		expect(existsSync(join(documents, "Argon", "2026-12-12"))).toBe(true);
	});

	it("with onlyIfEmpty, keeps a directory with files in it", async () => {
		const folderless = dirs();
		const dir = await folderless.create();
		writeFileSync(join(dir, "notes.md"), "x");
		expect(await folderless.remove(dir, { onlyIfEmpty: true })).toBe(false);
		expect(existsSync(dir)).toBe(true);
		expect(folderless.has(dir)).toBe(true);
	});

	it("deletes links inside the directory, not what they point to", async () => {
		const folderless = dirs();
		const dir = await folderless.create();
		const outside = join(base, "keep");
		mkdirSync(outside);
		writeFileSync(join(outside, "precious.txt"), "x");
		symlinkSync(outside, join(dir, "link"));
		await folderless.remove(dir);
		expect(existsSync(join(outside, "precious.txt"))).toBe(true);
	});

	it("never deletes a directory it did not make", async () => {
		const folderless = dirs();
		await folderless.load();
		const mine = join(documents, "Argon", "mine");
		mkdirSync(mine, { recursive: true });
		expect(await folderless.remove(mine)).toBe(false);
		expect(existsSync(mine)).toBe(true);
	});

	it("refuses a directory that became a project, or a manifest entry outside its root", async () => {
		const folderless = dirs();
		const dir = await folderless.create();
		projects = [dir];
		expect(await folderless.remove(dir)).toBe(false);
		expect(existsSync(dir)).toBe(true);

		projects = [];
		const stray = join(base, "stray");
		mkdirSync(stray);
		writeFileSync(
			join(argonHome, "folderless.json"),
			JSON.stringify({ dirs: { [stray]: { root: join(documents, "Argon"), createdAt: 0 } } }),
		);
		const tampered = dirs();
		await tampered.load();
		expect(await tampered.remove(stray)).toBe(false);
		expect(existsSync(stray)).toBe(true);
	});

	it("refuses a registered path that was replaced by a link", async () => {
		const folderless = dirs();
		const dir = await folderless.create();
		rmSync(dir, { recursive: true });
		const target = join(base, "target");
		mkdirSync(target);
		symlinkSync(target, dir);
		expect(await folderless.remove(dir)).toBe(false);
		expect(existsSync(target)).toBe(true);
	});
});

describe("FolderlessDirs.sweep", () => {
	it("deletes old unreferenced directories, keeps referenced and young ones, forgets missing ones", async () => {
		const folderless = dirs();
		const old = await folderless.create();
		const used = await folderless.create();
		const young = await folderless.create();
		const gone = await folderless.create();
		rmSync(gone, { recursive: true });
		const past = (now.getTime() - ORPHAN_AGE_MS - 1000) / 1000;
		for (const dir of [old, used]) utimesSync(dir, past, past);
		utimesSync(young, now.getTime() / 1000, now.getTime() / 1000);

		await folderless.sweep([used]);

		expect(existsSync(old)).toBe(false);
		expect(existsSync(used)).toBe(true);
		expect(existsSync(young)).toBe(true);
		expect(Object.keys(manifest().dirs).sort()).toEqual([used, young].sort());
	});
});

describe("legacy shared directory", () => {
	it("registers $ARGON_HOME/scratch so its last session's deletion removes it", async () => {
		const legacy = join(argonHome, "scratch");
		mkdirSync(legacy);
		writeFileSync(join(legacy, "old.txt"), "x");
		const folderless = dirs();
		await folderless.load();
		expect(folderless.has(legacy)).toBe(true);
		expect(await folderless.remove(legacy)).toBe(true);
		expect(existsSync(legacy)).toBe(false);
		expect(existsSync(argonHome)).toBe(true);
	});
});

describe("FolderlessDirs.info", () => {
	it("counts files and bytes without following links", async () => {
		const folderless = dirs();
		const dir = await folderless.create();
		mkdirSync(join(dir, "sub"));
		writeFileSync(join(dir, "a.txt"), "12345");
		writeFileSync(join(dir, "sub", "b.txt"), "123");
		symlinkSync(base, join(dir, "link"));
		// The link counts as one entry of its own size; nothing under `base` is walked.
		const linkSize = lstatSync(join(dir, "link")).size;
		expect(await folderless.info(dir)).toEqual({ dir, files: 3, bytes: 8 + linkSize });
	});
});
