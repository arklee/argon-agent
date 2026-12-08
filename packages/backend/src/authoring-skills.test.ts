import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { SubagentSettings } from "@argon/shared";
import type { ExtensionAPI, ResourcesDiscoverResult } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { createAuthoringSkillExtensions, listBuiltinSkills, resolveAuthoringSkillPath } from "./authoring-skills.ts";
import { ExtensionConfigStore } from "./extension-config.ts";
import { log } from "./log.ts";

it.each([
	{ disabled: [], customize: true, reasons: [undefined, undefined, undefined] },
	{ disabled: [], customize: false, reasons: [undefined, "subagent-customize-off", undefined] },
	{ disabled: [], customize: undefined, reasons: [undefined, "subagent-customize-off", undefined] },
	{ disabled: ["subagent"], customize: true, reasons: [undefined, "subagent-customize-off", undefined] },
	{ disabled: ["subagent-authoring"], customize: false, reasons: [undefined, "extension-disabled", undefined] },
	{
		disabled: ["extension-authoring", "subagent-authoring", "subagent", "extension-adapting"],
		customize: true,
		reasons: ["extension-disabled", "extension-disabled", "extension-disabled"],
	},
])("lists built-in skills using global selection: %j", async ({ disabled, customize, reasons }) => {
	const agentDir = await mkdtemp(join(tmpdir(), "argon-builtin-skills-"));
	try {
		await writeFile(
			join(agentDir, "settings.json"),
			JSON.stringify({ extensions: disabled.map((name) => `-builtin:${name}`) }),
		);
		const config = new ExtensionConfigStore(agentDir);
		const skills = listBuiltinSkills((await config.list()).items, { customize });
		expect(skills.map((skill) => skill.name)).toEqual(["argon-extension", "argon-subagent", "argon-adapt-extension"]);
		expect(skills.map((skill) => skill.disabledReason)).toEqual(reasons);
		expect(skills.map((skill) => skill.enabled)).toEqual(reasons.map((reason) => reason === undefined));
		for (const skill of skills) {
			expect(skill.path).toBe(join(resolveAuthoringSkillPath(skill.name)!, "SKILL.md"));
			expect(skill.description.length).toBeGreaterThan(0);
			expect(readFileSync(skill.path, "utf8")).toContain(skill.description);
		}
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

it("uses Argon's global policy overrides of pi selection", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "argon-builtin-policy-"));
	try {
		await writeFile(join(agentDir, "settings.json"), JSON.stringify({ extensions: ["-builtin:extension-authoring"] }));
		await writeFile(
			join(agentDir, "extension-policy.json"),
			JSON.stringify({
				"builtin:extension-authoring": { enabled: true },
				"builtin:subagent": { enabled: false },
				"builtin:extension-adapting": { enabled: false },
			}),
		);
		const config = new ExtensionConfigStore(agentDir);
		const skills = listBuiltinSkills((await config.list()).items, { customize: true });
		expect(skills.map((skill) => skill.disabledReason)).toEqual([
			undefined,
			"subagent-customize-off",
			"extension-disabled",
		]);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

it("parses YAML frontmatter and skips missing built-in skill directories", async () => {
	const root = await mkdtemp(join(tmpdir(), "argon-builtin-frontmatter-"));
	const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
	try {
		const directory = join(root, "skills/argon-extension");
		await mkdir(directory, { recursive: true });
		await writeFile(
			join(directory, "SKILL.md"),
			"---\nname: custom-name\ndescription: >-\n  Multi-line\n  description.\n---\n",
		);
		expect(
			listBuiltinSkills(
				[{ id: "builtin:extension-authoring", enabled: true }],
				{},
				pathToFileURL(join(root, "entry.js")).href,
			),
		).toEqual([
			{
				name: "custom-name",
				description: "Multi-line description.",
				path: join(directory, "SKILL.md"),
				extensionId: "builtin:extension-authoring",
				enabled: true,
			},
		]);
		expect(warn).toHaveBeenCalledTimes(2);
	} finally {
		warn.mockRestore();
		await rm(root, { recursive: true, force: true });
	}
});

function discover(getSettings: () => SubagentSettings, subagentEnabled = true, source = "builtin") {
	return createAuthoringSkillExtensions(getSettings).map((extension) => {
		let handler: (() => ResourcesDiscoverResult | undefined) | undefined;
		extension.factory({
			on: (_event: string, callback: typeof handler) => {
				handler = callback;
			},
			getAllTools: () =>
				subagentEnabled ? [{ name: "subagent", sourceInfo: { source, path: "builtin:subagent" } }] : [],
		} as unknown as ExtensionAPI);
		return { extension, run: () => handler?.() };
	});
}

it("contributes three existing skills through separate toggleable built-ins", () => {
	const entries = discover(() => ({ customize: true }));
	expect(entries.map(({ extension }) => extension.name)).toEqual([
		"extension-authoring",
		"subagent-authoring",
		"extension-adapting",
	]);
	for (const { extension, run } of entries) {
		expect(extension).toMatchObject({ builtin: true, replaceable: true });
		const paths = run()?.skillPaths;
		expect(paths).toHaveLength(1);
		expect(existsSync(join(paths![0]!, "SKILL.md"))).toBe(true);
	}
});

it.each([{}, { customize: false }])("omits subagent authoring with customization off: %j", (settings) => {
	const entries = discover(() => settings);
	expect(entries[1]!.run()).toBeUndefined();
	expect(entries[0]!.run()?.skillPaths).toHaveLength(1);
	expect(entries[2]!.run()?.skillPaths).toHaveLength(1);
});

it("omits subagent authoring when the built-in subagent is disabled or replaced", () => {
	expect(discover(() => ({ customize: true }), false)[1]!.run()).toBeUndefined();
	expect(discover(() => ({ customize: true }), true, "local")[1]!.run()).toBeUndefined();
});

it("reads current customization on every discovery, including reload", () => {
	let customize = false;
	const entry = discover(() => ({ customize }))[1]!;
	expect(entry.run()).toBeUndefined();
	customize = true;
	expect(entry.run()?.skillPaths).toHaveLength(1);
	customize = false;
	expect(entry.run()).toBeUndefined();
});

it("resolves real unpacked desktop and remote paths from entries and chunks; warns only once if missing", async () => {
	const root = await mkdtemp(join(tmpdir(), "argon-skills-"));
	const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
	try {
		for (const base of [join(root, "app.asar.unpacked/out/main"), join(root, "app")]) {
			const skill = join(base, "skills/argon-extension");
			await mkdir(skill, { recursive: true });
			await writeFile(join(skill, "SKILL.md"), "test");
			for (const entry of ["backend.js", "chunks/shared.js"]) {
				const modulePath = join(base, entry).replace("app.asar.unpacked", "app.asar");
				expect(resolveAuthoringSkillPath("argon-extension", pathToFileURL(modulePath).href)).toBe(skill);
			}
		}
		const missing = pathToFileURL(join(root, "missing/entry.js")).href;
		expect(resolveAuthoringSkillPath("argon-extension", missing)).toBeUndefined();
		expect(resolveAuthoringSkillPath("argon-extension", missing)).toBeUndefined();
		expect(warn).toHaveBeenCalledTimes(1);
	} finally {
		warn.mockRestore();
		await rm(root, { recursive: true, force: true });
	}
});

it("defaults optional builtins off and enables plan mode through policy", async () => {
	const agentDir = await mkdtemp(join(tmpdir(), "argon-builtin-defaults-"));
	try {
		const config = new ExtensionConfigStore(agentDir);
		for (const name of [
			"plan-mode",
			"bash-interceptor",
			"edit-fuzzy",
			"edit-guard",
			"read-enhance",
			"read-supersede",
			"turn-recovery",
		]) {
			const id = `builtin:${name}`;
			expect((await config.list()).items.find((item) => item.id === id)?.enabled).toBe(false);
			expect(config.allowsLoaded(id)).toBe(false);
		}
		await config.change("builtin:plan-mode", { enabled: true });
		expect((await config.list()).items.find((item) => item.id === "builtin:plan-mode")?.enabled).toBe(true);
		expect(config.allowsLoaded("builtin:plan-mode")).toBe(true);
	} finally {
		await rm(agentDir, { recursive: true, force: true });
	}
});

it("registers pre-approval extensions once and in guard order", async () => {
	const { createPreApprovalExtensions } = await import("./builtin-extensions.ts");
	expect(createPreApprovalExtensions().map((entry) => entry.name)).toEqual([
		"bash-interceptor",
		"edit-guard",
		"read-enhance",
		"edit-fuzzy",
	]);
});
