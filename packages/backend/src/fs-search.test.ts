import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { searchFiles } from "./fs-search.ts";

const dirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "argon-fs-search-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length) {
		rmSync(dirs.pop()!, { recursive: true, force: true });
	}
});

describe("searchFiles", () => {
	it("searches literal text, respects caseSensitive and regex, and truncates at limit", async () => {
		const root = makeTempDir();
		mkdirSync(join(root, "src"));
		writeFileSync(join(root, "src", "a.ts"), "const Hello = 1;\nconst hello = 2;\n");
		writeFileSync(join(root, "src", "b.ts"), "export function greet() {\n  return 'hello';\n}\n");

		const ci = await searchFiles(root, { root, query: "hello" });
		expect(ci.truncated).toBe(false);
		expect(ci.matches).toHaveLength(3);

		const cs = await searchFiles(root, { root, query: "Hello", caseSensitive: true });
		expect(cs.matches).toHaveLength(1);
		expect(cs.matches[0]).toMatchObject({ path: "src/a.ts", line: 1 });

		const rx = await searchFiles(root, { root, query: "greet\\(\\)", regex: true });
		expect(rx.matches).toHaveLength(1);
		expect(rx.matches[0]).toMatchObject({ path: "src/b.ts", line: 1 });

		const limited = await searchFiles(root, { root, query: "hello", limit: 1 });
		expect(limited.matches).toHaveLength(1);
		expect(limited.truncated).toBe(true);
	});

	it("rejects empty queries", async () => {
		const root = makeTempDir();
		await expect(searchFiles(root, { root, query: "   " })).rejects.toThrow(/empty/i);
	});
});
