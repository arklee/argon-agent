import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ModelPrefs } from "../src/model-prefs.ts";

let home: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "argon-model-prefs-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

it("replaces high with max in memory and on disk", async () => {
	const prefs = new ModelPrefs(home);
	const model = { provider: "openai", id: "gpt-6.3-astra" };
	for (const level of ["high", "max"]) {
		await prefs.setThinkingLevel(model, level);
		expect(prefs.thinkingLevel(model)).toBe(level);
		expect(new ModelPrefs(home).thinkingLevel(model)).toBe(level);
	}
});

it("persists levels by base provider and serializes queued writes", async () => {
	const prefs = new ModelPrefs(home);
	void prefs.setThinkingLevel({ provider: "openai@acct2", id: "model" }, "high");
	void prefs.setThinkingLevel({ provider: "other", id: "model" }, "low");
	await prefs.flush();
	expect(JSON.parse(readFileSync(join(home, "model-prefs.json"), "utf8"))).toEqual({
		thinking: { "openai/model": "high", "other/model": "low" },
	});
	expect(new ModelPrefs(home).thinkingLevel({ provider: "openai@another", id: "model" })).toBe("high");
});

it("ignores malformed files and invalid levels", async () => {
	const path = join(home, "model-prefs.json");
	writeFileSync(path, "{");
	expect(new ModelPrefs(home).thinkingLevel({ provider: "p", id: "m" })).toBeUndefined();
	writeFileSync(path, JSON.stringify({ thinking: { "p/m": "invalid", "p/good": "medium", "p/bad": 1 } }));
	const prefs = new ModelPrefs(home);
	await prefs.setThinkingLevel({ provider: "p", id: "good" }, "bogus");
	expect(prefs.thinkingLevel({ provider: "p", id: "m" })).toBeUndefined();
	expect(prefs.thinkingLevel({ provider: "p", id: "good" })).toBe("medium");
	await prefs.setThinkingLevel({ provider: "p", id: "new" }, "off");
	expect(JSON.parse(readFileSync(path, "utf8")).thinking).toEqual({ "p/good": "medium", "p/new": "off" });
});
