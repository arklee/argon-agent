import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { AgentConfigStore, sanitizeAgentConfig } from "./tool-presets.ts";

const base = { mode: "classic" };
it("accepts only supported VM state modes without changing the legacy default", () => {
	for (const mode of ["codex_vm", "ptc"]) {
		for (const vmStateMode of ["persistent", "per-call"] as const) {
			expect(sanitizeAgentConfig({ mode, vmStateMode })).toEqual({ mode, vmStateMode });
		}
		for (const vmStateMode of [undefined, null, "invalid", true, {}]) {
			expect(sanitizeAgentConfig({ mode, vmStateMode })).toEqual({ mode });
		}
	}
});
it("round-trips VM state through save, load and preset overrides", async () => {
	const home = await mkdtemp(join(tmpdir(), "argon-vm-config-"));
	try {
		const store = new AgentConfigStore(home);
		for (const mode of ["codex_vm", "ptc"]) {
			for (const vmStateMode of ["persistent", "per-call"] as const) {
				expect(await store.save({ mode, vmStateMode })).toMatchObject({ mode, vmStateMode });
				const loaded = new AgentConfigStore(home);
				await loaded.load();
				expect(loaded.getInfo()).toMatchObject({ mode, vmStateMode });
				expect(
					await loaded.applyPreset({ presetId: mode === "ptc" ? "deepseek" : "codex", overrides: { vmStateMode } }),
				).toMatchObject({ mode, vmStateMode });
			}
		}
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});
it("folds legacy names with explicit fields winning and strips all managed tool names", () => {
	expect(
		sanitizeAgentConfig({
			...base,
			tools: {
				include: ["apply_patch", "web_run", "codex_imagegen", "url_context", "bash"],
				exclude: ["edit", "web_search"],
			},
		}),
	).toMatchObject({
		editTool: "apply_patch",
		features: { "codex-imagegen": true, "web-search": false },
		tools: { include: ["bash"] },
	});
	expect(
		sanitizeAgentConfig({
			...base,
			editTool: "edit",
			features: { "codex-web-run": false },
			tools: { include: ["apply_patch", "web_run"] },
		}),
	).toEqual({ ...base, editTool: "edit", features: { "codex-web-run": false, "web-search": true } });
	for (const tools of [{ include: ["write"] }, { exclude: ["apply_patch"] }])
		expect(sanitizeAgentConfig({ ...base, tools })?.editTool).toBe("edit");
	expect(sanitizeAgentConfig({ ...base, tools: { exclude: ["edit"] } })).toEqual(base);
});
it("folds on load/save, preserves missing keys, and clears explicit auto/empty fields", async () => {
	const home = await mkdtemp(join(tmpdir(), "argon-fold-"));
	try {
		await writeFile(
			join(home, "agent-config.json"),
			JSON.stringify({ config: { ...base, tools: { include: ["apply_patch", "web_run"] } } }),
		);
		const store = new AgentConfigStore(home);
		await store.load();
		expect(store.get()).toMatchObject({ editTool: "apply_patch", features: { "web-search": true } });
		await store.save({ ...base, editTool: "auto", features: {} });
		expect(store.get().editTool).toBe("auto");
		expect(store.get().features).toBeUndefined();
		await store.save({ ...base, tools: { include: ["write", "web_search"] } });
		expect(store.get()).toMatchObject({ editTool: "edit", features: { "web-search": true } });
		expect(JSON.parse(await readFile(join(home, "agent-config.json"), "utf8")).config.tools).toBeUndefined();
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});
