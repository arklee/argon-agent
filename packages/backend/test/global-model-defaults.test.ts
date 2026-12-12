import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import { globalModelDefaults, readPiSettings, writePiSettings } from "../src/settings.ts";

let root: string | undefined;
afterEach(() => {
	if (root) rmSync(root, { recursive: true, force: true });
	root = undefined;
});

it("keeps the global max default when passed an invalid level", async () => {
	root = mkdtempSync(join(tmpdir(), "argon-thinking-default-"));
	await writePiSettings(root, { defaultThinkingLevel: "max" });
	await writePiSettings(root, { defaultThinkingLevel: "invalid" });
	expect(readPiSettings(root, undefined).pi.defaultThinkingLevel).toBe("max");
});

it("reads the default model and thinking level from global settings only", async () => {
	root = mkdtempSync(join(tmpdir(), "argon-model-defaults-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(agentDir);
	mkdirSync(join(cwd, CONFIG_DIR_NAME), { recursive: true });
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ defaultProvider: "openai", defaultModel: "global-model", defaultThinkingLevel: "low" }),
	);
	writeFileSync(
		join(cwd, CONFIG_DIR_NAME, "settings.json"),
		JSON.stringify({
			defaultProvider: "anthropic",
			defaultModel: "project-model",
			defaultThinkingLevel: "high",
			enabledModels: ["project-*"],
		}),
	);
	expect(readPiSettings(agentDir, cwd).pi).toMatchObject({
		defaultModel: { provider: "openai", id: "global-model" },
		defaultThinkingLevel: "low",
		enabledModels: ["project-*"],
	});
	const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
	expect(settings.getDefaultModel()).toBe("project-model");
	globalModelDefaults(settings);
	expect([settings.getDefaultProvider(), settings.getDefaultModel(), settings.getDefaultThinkingLevel()]).toEqual([
		"openai",
		"global-model",
		"low",
	]);
	settings.setDefaultModelAndProvider("google", "saved-model");
	await settings.reload();
	expect(settings.getDefaultModel()).toBe("saved-model");
	expect(readPiSettings(agentDir, cwd).pi.defaultModel).toEqual({ provider: "google", id: "saved-model" });
});

it("does not fill missing global defaults from legacy project settings", () => {
	root = mkdtempSync(join(tmpdir(), "argon-missing-defaults-"));
	mkdirSync(join(root, CONFIG_DIR_NAME));
	writeFileSync(
		join(root, CONFIG_DIR_NAME, "settings.json"),
		JSON.stringify({ defaultProvider: "openai", defaultModel: "old", defaultThinkingLevel: "high" }),
	);
	const { pi } = readPiSettings(join(root, "agent"), root);
	expect(pi.defaultModel).toBeUndefined();
	expect(pi.defaultThinkingLevel).toBeUndefined();
});
