import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "./config.ts";

describe("loadConfig", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("creates scratchDir under ARGON_HOME and exposes it on environment.scratchDir", () => {
		const argonHome = mkdtempSync(join(tmpdir(), "argon-config-test-"));
		dirs.push(argonHome);

		const config = loadConfig({ ARGON_HOME: argonHome });

		expect(config.scratchDir).toBe(join(argonHome, "scratch"));
		expect(config.environment.scratchDir).toBe(config.scratchDir);
		expect(existsSync(config.scratchDir)).toBe(true);
	});
});
