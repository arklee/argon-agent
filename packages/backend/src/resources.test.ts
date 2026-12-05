import "./bootstrap.ts";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SubagentSettings } from "@argon/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExtensionConfigStore } from "./extension-config.ts";
import { ResourcesStore } from "./resources.ts";

function setup() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "argon-resources-")));
	const homeDir = join(root, "home");
	const agentDir = join(root, "argon", "agent");
	const parentDir = join(root, "workspace");
	const projectDir = join(parentDir, "repo");
	const outsideDir = join(root, "outside");
	mkdirSync(homeDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });
	mkdirSync(outsideDir, { recursive: true });

	const changes: Array<{ scope: string; cwd?: string }> = [];
	const extensionConfig = new ExtensionConfigStore(agentDir);
	const subagentSettings: SubagentSettings = {};
	const store = new ResourcesStore(
		agentDir,
		() => true,
		() => [],
		async (target) => {
			changes.push(target);
		},
		extensionConfig,
		() => subagentSettings,
	);
	return {
		root,
		homeDir,
		agentDir,
		parentDir,
		projectDir,
		outsideDir,
		store,
		changes,
		extensionConfig,
		subagentSettings,
	};
}

describe("ResourcesStore", () => {
	let prevHome: string | undefined;
	let cleanupDirs: string[] = [];

	beforeEach(() => {
		prevHome = process.env.HOME;
		cleanupDirs = [];
	});

	afterEach(() => {
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		for (const dir of cleanupDirs) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("lists global built-in skills independently of cwd and reads current settings and policy", async () => {
		const env = setup();
		cleanupDirs.push(env.root);
		process.env.HOME = env.homeDir;
		mkdirSync(join(env.projectDir, ".argon"));
		writeFileSync(
			join(env.projectDir, ".argon/settings.json"),
			JSON.stringify({ extensions: ["-builtin:extension-authoring", "-builtin:subagent"] }),
		);
		const global = await env.store.list();
		expect(global.builtinSkills).toHaveLength(3);
		expect((await env.store.list(env.projectDir)).builtinSkills).toEqual(global.builtinSkills);
		expect(global.builtinSkills?.[1]?.disabledReason).toBe("subagent-customize-off");
		env.subagentSettings.customize = true;
		expect((await env.store.list()).builtinSkills?.[1]).toMatchObject({ enabled: true });
		await env.extensionConfig.change("builtin:subagent-authoring", { enabled: false });
		expect((await env.store.list()).builtinSkills?.[1]).toMatchObject({
			enabled: false,
			disabledReason: "extension-disabled",
		});
	});

	it("reads listed built-in skill files as read-only and rejects mutations and unlisted paths", async () => {
		const env = setup();
		cleanupDirs.push(env.root);
		process.env.HOME = env.homeDir;
		const snapshot = await env.store.list();
		expect(snapshot.builtinSkills).toHaveLength(3);
		for (const skill of snapshot.builtinSkills!) {
			for (const cwd of [undefined, env.projectDir]) {
				const params = { kind: "skill" as const, path: skill.path, cwd };
				const read = await env.store.readText(params);
				expect(read).toMatchObject({
					path: skill.path,
					text: readFileSync(skill.path, "utf8"),
					exists: true,
					editable: false,
				});
				expect(read.version).toBeTruthy();
				await expect(env.store.writeText({ ...params, text: read.text, version: read.version })).rejects.toMatchObject({
					code: "bad_request",
				});
				await expect(env.store.delete(params)).rejects.toMatchObject({ code: "bad_request" });
				await expect(env.store.setEnabled({ ...params, scope: "global", enabled: false })).rejects.toMatchObject({
					code: "not_found",
				});
			}
			await expect(
				env.store.readText({ kind: "skill", path: join(skill.path, "../references/unlisted.md") }),
			).rejects.toMatchObject({ code: "not_found" });
		}
		expect(env.changes).toEqual([]);
	});

	it("manages global, project, and read-only ancestor context files", async () => {
		const env = setup();
		cleanupDirs.push(env.root);
		process.env.HOME = env.homeDir;

		// Global missing placeholder
		const initialGlobal = await env.store.list();
		expect(initialGlobal.contextFiles).toHaveLength(1);
		expect(initialGlobal.contextFiles[0]).toMatchObject({
			role: "global",
			fileName: "AGENTS.md",
			exists: false,
			editable: true,
		});

		const globalTarget = initialGlobal.contextFiles[0]!.path;
		const emptyRead = await env.store.readText({ kind: "context", path: globalTarget });
		expect(emptyRead.exists).toBe(false);
		expect(emptyRead.editable).toBe(true);
		expect(emptyRead.text).toBe("");

		const written = await env.store.writeText({
			kind: "context",
			path: globalTarget,
			text: "# Global Rules\nBe concise.\n",
			version: emptyRead.version,
		});
		expect(written.path).toBe(globalTarget);
		expect(written.version).toBeTruthy();
		expect(readFileSync(globalTarget, "utf8")).toBe("# Global Rules\nBe concise.\n");
		expect(env.changes).toContainEqual({ scope: "global" });

		// Conflict on stale version
		await expect(
			env.store.writeText({
				kind: "context",
				path: globalTarget,
				text: "overwrite",
				version: emptyRead.version,
			}),
		).rejects.toMatchObject({ code: "conflict" });

		// Delete global context file
		await env.store.delete({ kind: "context", path: globalTarget });
		expect(existsSync(globalTarget)).toBe(false);

		// Ancestor AGENTS.md + project CLAUDE.md
		const ancestorPath = join(env.parentDir, "AGENTS.md");
		const projectClaudePath = join(env.projectDir, "CLAUDE.md");
		writeFileSync(ancestorPath, "# Ancestor rules\n", "utf8");
		writeFileSync(projectClaudePath, "# Project Claude rules\n", "utf8");

		const projectList = await env.store.list(env.projectDir);
		expect(projectList.contextFiles.map((f) => [f.role, f.fileName, f.editable])).toEqual([
			["global", "AGENTS.md", true],
			["ancestor", "AGENTS.md", false],
			["project", "CLAUDE.md", true],
		]);

		// Edit project CLAUDE.md in place
		const readProject = await env.store.readText({
			kind: "context",
			path: projectClaudePath,
			cwd: env.projectDir,
		});
		await env.store.writeText({
			kind: "context",
			path: projectClaudePath,
			text: "# Updated Claude rules\n",
			version: readProject.version,
			cwd: env.projectDir,
		});
		expect(readFileSync(projectClaudePath, "utf8")).toBe("# Updated Claude rules\n");

		// Ancestor is read-only
		const readAncestor = await env.store.readText({
			kind: "context",
			path: ancestorPath,
			cwd: env.projectDir,
		});
		expect(readAncestor.editable).toBe(false);
		await expect(
			env.store.writeText({
				kind: "context",
				path: ancestorPath,
				text: "hack",
				version: readAncestor.version,
				cwd: env.projectDir,
			}),
		).rejects.toMatchObject({ code: "bad_request" });
		await expect(env.store.delete({ kind: "context", path: ancestorPath, cwd: env.projectDir })).rejects.toMatchObject({
			code: "bad_request",
		});
	});

	it("creates, validates, edits, toggles, and deletes skills (including ~/.agents/skills and symlinks)", async () => {
		const env = setup();
		cleanupDirs.push(env.root);
		process.env.HOME = env.homeDir;

		// Validation errors
		await expect(
			env.store.createSkill({
				scope: "global",
				name: "Invalid_Name",
				description: "desc",
				body: "hi",
			}),
		).rejects.toMatchObject({ code: "bad_request" });
		await expect(
			env.store.createSkill({
				scope: "global",
				name: "valid-name",
				description: "   ",
				body: "hi",
			}),
		).rejects.toMatchObject({ code: "bad_request" });

		// Create global & project skills
		const createdGlobal = await env.store.createSkill({
			scope: "global",
			name: "shared-skill",
			description: "Global skill description",
			body: "Follow global steps.",
			disableModelInvocation: true,
		});
		expect(existsSync(createdGlobal.path)).toBe(true);

		// Duplicate rejected
		await expect(
			env.store.createSkill({
				scope: "global",
				name: "shared-skill",
				description: "Another",
				body: "dup",
			}),
		).rejects.toMatchObject({ code: "conflict" });

		const createdProject = await env.store.createSkill({
			scope: "project",
			cwd: env.projectDir,
			name: "repo-skill",
			description: "Project skill description",
			body: "Follow project steps.",
		});
		expect(existsSync(createdProject.path)).toBe(true);

		// Also create ~/.agents/skills/shared-skill with same name to verify toggle disambiguation
		const agentsSkillDir = join(env.homeDir, ".agents", "skills", "shared-skill");
		mkdirSync(agentsSkillDir, { recursive: true });
		const agentsSkillFile = join(agentsSkillDir, "SKILL.md");
		writeFileSync(
			agentsSkillFile,
			"---\nname: shared-skill\ndescription: Agents dir skill\n---\n\nFrom .agents\n",
			"utf8",
		);

		const listed = await env.store.list(env.projectDir);
		const globalSkill = listed.skills.find((s) => s.path === createdGlobal.path);
		const agentsSkill = listed.skills.find((s) => s.path === agentsSkillFile);
		const projectSkill = listed.skills.find((s) => s.path === createdProject.path);
		expect(globalSkill).toMatchObject({
			name: "shared-skill",
			scope: "global",
			origin: "local",
			disableModelInvocation: true,
			enabled: true,
			editable: true,
			deletable: true,
			isDirectorySkill: true,
		});
		expect(agentsSkill).toMatchObject({
			name: "shared-skill",
			scope: "global",
			origin: "agents",
			enabled: true,
			editable: true,
		});
		expect(projectSkill).toMatchObject({
			name: "repo-skill",
			scope: "project",
			origin: "local",
			enabled: true,
		});

		// Reject invalid frontmatter on writeText
		const readGlobal = await env.store.readText({ kind: "skill", path: createdGlobal.path, cwd: env.projectDir });
		await expect(
			env.store.writeText({
				kind: "skill",
				path: createdGlobal.path,
				text: "---\nname: shared-skill\n---\nMissing description\n",
				version: readGlobal.version,
				cwd: env.projectDir,
			}),
		).rejects.toMatchObject({ code: "bad_request" });

		// Broken existing skill is still listed with diagnostics so user can edit/fix it
		const brokenDir = join(env.agentDir, "skills", "broken-skill");
		mkdirSync(brokenDir, { recursive: true });
		const brokenPath = join(brokenDir, "SKILL.md");
		writeFileSync(brokenPath, "---\nname: broken-skill\n---\nNo description yet\n", "utf8");
		const withBroken = await env.store.list(env.projectDir);
		const brokenInfo = withBroken.skills.find((s) => s.path === brokenPath);
		expect(brokenInfo).toBeDefined();
		expect(brokenInfo?.diagnostics?.length).toBeGreaterThan(0);
		expect(brokenInfo?.editable).toBe(true);

		// Toggle ~/.agents/skills/shared-skill off without disabling ~/.argon/agent/skills/shared-skill
		await env.store.setEnabled({
			kind: "skill",
			path: agentsSkillFile,
			scope: "global",
			enabled: false,
		});
		const afterDisableAgents = await env.store.list(env.projectDir);
		expect(afterDisableAgents.skills.find((s) => s.path === agentsSkillFile)?.enabled).toBe(false);
		expect(afterDisableAgents.skills.find((s) => s.path === createdGlobal.path)?.enabled).toBe(true);

		// Re-enable ~/.agents/skills/shared-skill
		await env.store.setEnabled({
			kind: "skill",
			path: agentsSkillFile,
			scope: "global",
			enabled: true,
		});
		const afterReenableAgents = await env.store.list(env.projectDir);
		expect(afterReenableAgents.skills.find((s) => s.path === agentsSkillFile)?.enabled).toBe(true);

		// Toggle project skill off & on
		await env.store.setEnabled({
			kind: "skill",
			path: createdProject.path,
			scope: "project",
			cwd: env.projectDir,
			enabled: false,
		});
		expect((await env.store.list(env.projectDir)).skills.find((s) => s.path === createdProject.path)?.enabled).toBe(
			false,
		);
		await env.store.setEnabled({
			kind: "skill",
			path: createdProject.path,
			scope: "project",
			cwd: env.projectDir,
			enabled: true,
		});
		expect((await env.store.list(env.projectDir)).skills.find((s) => s.path === createdProject.path)?.enabled).toBe(
			true,
		);

		// Deleting a regular directory skill removes folder and extra files
		const extraFile = join(env.projectDir, ".argon", "skills", "repo-skill", "scripts", "helper.sh");
		mkdirSync(join(env.projectDir, ".argon", "skills", "repo-skill", "scripts"), { recursive: true });
		writeFileSync(extraFile, "echo ok\n", "utf8");
		const withExtra = await env.store.list(env.projectDir);
		expect(withExtra.skills.find((s) => s.path === createdProject.path)?.extraFiles).toEqual(["scripts/helper.sh"]);

		await env.store.delete({ kind: "skill", path: createdProject.path, cwd: env.projectDir });
		expect(existsSync(join(env.projectDir, ".argon", "skills", "repo-skill"))).toBe(false);

		// Deleting a symlinked skill directory only unlinks the symlink and preserves the target outside root
		const externalSkillDir = join(env.outsideDir, "ext-skill");
		mkdirSync(externalSkillDir, { recursive: true });
		const externalSkillFile = join(externalSkillDir, "SKILL.md");
		writeFileSync(externalSkillFile, "---\nname: ext-skill\ndescription: External\n---\n\nExternal body\n", "utf8");
		const symlinkDir = join(env.agentDir, "skills", "ext-skill");
		symlinkSync(externalSkillDir, symlinkDir);
		expect(lstatSync(symlinkDir).isSymbolicLink()).toBe(true);

		const symlinkSkillPath = join(symlinkDir, "SKILL.md");
		await env.store.delete({ kind: "skill", path: symlinkSkillPath, cwd: env.projectDir });
		expect(existsSync(symlinkDir)).toBe(false);
		expect(existsSync(externalSkillFile)).toBe(true);
	});

	it("creates, edits, toggles, and deletes prompt templates and rejects unauthorized paths", async () => {
		const env = setup();
		cleanupDirs.push(env.root);
		process.env.HOME = env.homeDir;

		const globalPrompt = await env.store.createPrompt({
			scope: "global",
			name: "quick-check",
			description: "Run quick checks",
			argumentHint: "<target>",
			body: "Check $1 carefully.",
		});
		const projectPrompt = await env.store.createPrompt({
			scope: "project",
			cwd: env.projectDir,
			name: "deploy-note",
			body: "Summarize changes since main.",
		});

		const listed = await env.store.list(env.projectDir);
		expect(listed.prompts.find((p) => p.path === globalPrompt.path)).toMatchObject({
			name: "quick-check",
			description: "Run quick checks",
			argumentHint: "<target>",
			scope: "global",
			origin: "local",
			enabled: true,
			editable: true,
			deletable: true,
		});
		expect(listed.prompts.find((p) => p.path === projectPrompt.path)).toMatchObject({
			name: "deploy-note",
			description: "Summarize changes since main.",
			scope: "project",
			origin: "local",
			enabled: true,
		});

		const readPrompt = await env.store.readText({ kind: "prompt", path: projectPrompt.path, cwd: env.projectDir });
		await env.store.writeText({
			kind: "prompt",
			path: projectPrompt.path,
			text: "---\ndescription: Deploy summary\n---\n\nUpdated body.\n",
			version: readPrompt.version,
			cwd: env.projectDir,
		});
		await env.store.setEnabled({
			kind: "prompt",
			path: projectPrompt.path,
			scope: "project",
			cwd: env.projectDir,
			enabled: false,
		});
		const afterToggle = await env.store.list(env.projectDir);
		expect(afterToggle.prompts.find((p) => p.path === projectPrompt.path)).toMatchObject({
			description: "Deploy summary",
			enabled: false,
		});

		await env.store.delete({ kind: "prompt", path: projectPrompt.path, cwd: env.projectDir });
		expect(existsSync(projectPrompt.path)).toBe(false);

		// Security: reject arbitrary paths outside discovered resources
		const secretFile = join(env.outsideDir, "secret.md");
		writeFileSync(secretFile, "top secret", "utf8");
		await expect(env.store.readText({ kind: "context", path: secretFile, cwd: env.projectDir })).rejects.toMatchObject({
			code: "not_found",
		});
		await expect(
			env.store.readText({ kind: "skill", path: "../../etc/passwd", cwd: env.projectDir }),
		).rejects.toMatchObject({ code: "not_found" });
		await expect(
			env.store.writeText({
				kind: "prompt",
				path: secretFile,
				text: "pwned",
				version: "abc",
				cwd: env.projectDir,
			}),
		).rejects.toMatchObject({ code: "not_found" });
		await expect(env.store.delete({ kind: "skill", path: secretFile, cwd: env.projectDir })).rejects.toMatchObject({
			code: "not_found",
		});
	});
});
