import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { PresetStore, sanitizeAgentPreset } from "./tool-presets.ts";

const base = { id: "custom", name: "Custom", mode: "classic" };
it("folds legacy names with explicit fields winning and strips all managed tool names", () => {
	expect(
		sanitizeAgentPreset({
			...base,
			tools: {
				include: ["apply_patch", "web_run", "codex_imagegen", "url_context", "bash"],
				exclude: ["edit", "web_search"],
			},
		}),
	).toMatchObject({
		editTool: "apply_patch",
		features: { "codex-web-run": true, "codex-imagegen": true, "web-search": false },
		tools: { include: ["bash"] },
	});
	expect(
		sanitizeAgentPreset({
			...base,
			editTool: "edit",
			features: { "codex-web-run": false },
			tools: { include: ["apply_patch", "web_run"] },
		}),
	).toEqual({ ...base, editTool: "edit", features: { "codex-web-run": false } });
	for (const tools of [{ include: ["write"] }, { exclude: ["apply_patch"] }])
		expect(sanitizeAgentPreset({ ...base, tools })?.editTool).toBe("edit");
	expect(sanitizeAgentPreset({ ...base, tools: { exclude: ["edit"] } })).toEqual(base);
});
it("folds on load/save, preserves missing keys for old clients, and clears explicit auto/empty fields", async () => {
	const home = await mkdtemp(join(tmpdir(), "argon-fold-"));
	try {
		await writeFile(
			join(home, "presets.json"),
			JSON.stringify([{ ...base, tools: { include: ["apply_patch", "web_run"] } }]),
		);
		const store = new PresetStore(home);
		await store.load();
		expect(store.find(base.id)).toMatchObject({ editTool: "apply_patch", features: { "codex-web-run": true } });
		await store.save(base);
		expect(store.find(base.id)).toMatchObject({ editTool: "apply_patch", features: { "codex-web-run": true } });
		await store.save({ ...base, editTool: "auto", features: {} });
		expect(store.find(base.id)?.editTool).toBeUndefined();
		expect(store.find(base.id)?.features).toBeUndefined();
		await store.save({ ...base, tools: { include: ["write", "web_search"] } });
		expect(store.find(base.id)).toMatchObject({ editTool: "edit", features: { "web-search": true } });
		expect(JSON.parse(await readFile(join(home, "presets.json"), "utf8")).presets[0].tools).toBeUndefined();
	} finally {
		await rm(home, { recursive: true, force: true });
	}
});
