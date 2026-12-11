import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";

describe("loadConfig", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("reports the default folderless root under the documents directory the desktop passes", () => {
		const base = mkdtempSync(join(tmpdir(), "argon-config-test-"));
		dirs.push(base);
		const documents = join(base, "Documents");
		mkdirSync(documents);

		const config = loadConfig({ ARGON_HOME: join(base, "home"), ARGON_DOCUMENTS_DIR: documents });

		expect(config.documentsDir).toBe(documents);
		expect(config.environment.folderlessDefaultRoot).toBe(join(documents, "Argon"));
		expect(existsSync(join(base, "home", "scratch"))).toBe(false);
	});
});
