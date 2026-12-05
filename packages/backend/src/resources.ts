/**
 * Discovery and management of pi-native resources (`AGENTS.md` / `CLAUDE.md`, skills, and prompt
 * templates) across global (`$ARGON_HOME/agent`) and project (`<cwd>`) scopes.
 *
 * Discovery and toggle persistence match pi 1.7.0 (`DefaultPackageManager`, `SettingsManager`,
 * `loadProjectContextFiles`, `loadSkills`, `parseFrontmatter`) without modifying pi itself.
 */

import { randomUUID } from "node:crypto";
import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
	ContextFileInfo,
	ContextFileRole,
	ManagedPromptInfo,
	ManagedResourceKind,
	ManagedResourcesSnapshot,
	ManagedSkillInfo,
	ResourceOrigin,
	ResourceScope,
	ResourceTextResult,
	SubagentSettings,
} from "@argon/shared";
import {
	DefaultPackageManager,
	loadProjectContextFiles,
	loadSkills,
	parseFrontmatter,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { listBuiltinSkills } from "./authoring-skills.ts";
import { BUILTIN_EXTENSION_NAMES } from "./builtin-extensions.ts";
import type { ExtensionConfigStore } from "./extension-config.ts";
import { configVersion } from "./models-config.ts";
import { canonicalProjectPath } from "./project-trust.ts";
import { RequestError } from "./request-error.ts";

const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_SKILL_NAME_LENGTH = 64;
const MAX_SKILL_DESCRIPTION_LENGTH = 1024;
const MAX_EXTRA_FILES = 50;
const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROMPT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

/** Matches pi's `loadContextFileFromDir` priority order. */
const CONTEXT_CANDIDATES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"] as const;

type ResourceChangedTarget = { scope: "global" } | { scope: "project"; cwd: string };

interface ResolvedItem {
	path: string;
	enabled: boolean;
	metadata: {
		source: string;
		scope: "user" | "project" | "temporary";
		origin: "package" | "top-level";
		baseDir?: string;
		packageRoot?: string;
	};
}

export function toPosix(path: string): string {
	return path.replaceAll("\\", "/");
}

function safeRealpath(target: string): string {
	try {
		return realpathSync(target);
	} catch {
		return resolve(target);
	}
}

export function isLexicallyWithinDir(root: string, candidate: string, strict = false): boolean {
	const resolvedRoot = resolve(root);
	const resolvedCandidate = resolve(candidate);
	const rel = relative(resolvedRoot, resolvedCandidate);
	if (!rel) return !strict;
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function isWithinDir(root: string, candidate: string, strict = false): boolean {
	const resolvedRoot = safeRealpath(root);
	const resolvedCandidate = safeRealpath(candidate);
	const rel = relative(resolvedRoot, resolvedCandidate);
	if (!rel) return !strict;
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function validateCwd(cwd: string | undefined): string {
	if (typeof cwd !== "string" || !cwd.trim()) {
		throw new RequestError("bad_request", "cwd is required");
	}
	let isDir = false;
	try {
		isDir = statSync(cwd).isDirectory();
	} catch {
		isDir = false;
	}
	if (!isDir) {
		throw new RequestError("bad_request", `Not a directory: ${cwd}`);
	}
	return canonicalProjectPath(cwd);
}

function userHomeDir(): string {
	return process.env.HOME || homedir();
}

function validateSkillName(raw: string): string {
	if (typeof raw !== "string") throw new RequestError("bad_request", "Skill name is required");
	const name = raw.trim();
	if (!name) throw new RequestError("bad_request", "Skill name is required");
	if (name.length > MAX_SKILL_NAME_LENGTH) {
		throw new RequestError("bad_request", `Skill name exceeds ${MAX_SKILL_NAME_LENGTH} characters`);
	}
	if (!SKILL_NAME_RE.test(name)) {
		throw new RequestError(
			"bad_request",
			"Skill name must use lowercase letters, digits, and single hyphens (e.g. my-skill)",
		);
	}
	return name;
}

function validateSkillDescription(raw: unknown): string {
	if (typeof raw !== "string" || !raw.trim()) {
		throw new RequestError("bad_request", "Skill description is required");
	}
	const description = raw.trim();
	if (description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
		throw new RequestError("bad_request", `Skill description exceeds ${MAX_SKILL_DESCRIPTION_LENGTH} characters`);
	}
	return description;
}

function validatePromptName(raw: string): string {
	if (typeof raw !== "string") throw new RequestError("bad_request", "Prompt name is required");
	const name = raw.trim().replace(/^\/+/, "");
	if (!name) throw new RequestError("bad_request", "Prompt name is required");
	if (name.length > MAX_SKILL_NAME_LENGTH) {
		throw new RequestError("bad_request", `Prompt name exceeds ${MAX_SKILL_NAME_LENGTH} characters`);
	}
	if (!PROMPT_NAME_RE.test(name)) {
		throw new RequestError(
			"bad_request",
			"Prompt name must start with a letter or digit and use only letters, digits, '.', '_' or '-'",
		);
	}
	return name;
}

function yamlScalar(value: string): string {
	// Quote via JSON when characters could be interpreted specially by YAML (colons, leading punctuation, newlines, etc.).
	if (/^[a-zA-Z0-9._/-]+$/.test(value) && !/^(true|false|null|yes|no|on|off|~)$/i.test(value)) {
		return value;
	}
	return JSON.stringify(value);
}

function serializeSkillMarkdown(input: {
	name: string;
	description: string;
	body: string;
	disableModelInvocation?: boolean;
}): string {
	const lines = ["---", `name: ${yamlScalar(input.name)}`, `description: ${yamlScalar(input.description)}`];
	if (input.disableModelInvocation) {
		lines.push("disable-model-invocation: true");
	}
	lines.push("---");
	const body = input.body.trim();
	return body ? `${lines.join("\n")}\n\n${body}\n` : `${lines.join("\n")}\n`;
}

function serializePromptMarkdown(input: { description?: string; argumentHint?: string; body: string }): string {
	const description = input.description?.trim() ?? "";
	const argumentHint = input.argumentHint?.trim() ?? "";
	const body = input.body.trim();
	if (!description && !argumentHint) {
		return body ? `${body}\n` : "";
	}
	const lines = ["---"];
	if (description) lines.push(`description: ${yamlScalar(description)}`);
	if (argumentHint) lines.push(`argument-hint: ${yamlScalar(argumentHint)}`);
	lines.push("---");
	return body ? `${lines.join("\n")}\n\n${body}\n` : `${lines.join("\n")}\n`;
}

function collectExtraFiles(skillDir: string): string[] {
	const files: string[] = [];
	const walk = (dir: string) => {
		if (files.length >= MAX_EXTRA_FILES) return;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
		} catch {
			return;
		}
		for (const entry of entries) {
			if (files.length >= MAX_EXTRA_FILES) break;
			if (entry.name === ".git" || entry.name === "node_modules") continue;
			const full = join(dir, entry.name);
			if (dir === skillDir && entry.name === "SKILL.md") continue;
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.isFile() || entry.isSymbolicLink()) {
				files.push(toPosix(relative(skillDir, full)));
			}
		}
	};
	walk(skillDir);
	return files;
}

function parsePromptSummary(filePath: string): {
	name: string;
	description: string;
	argumentHint?: string;
	diagnostics?: string[];
} {
	const name = basename(filePath, ".md");
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch (error) {
		return {
			name,
			description: "",
			diagnostics: [error instanceof Error ? error.message : "Failed to read prompt template"],
		};
	}
	let frontmatter: Record<string, unknown>;
	let body: string;
	try {
		const parsed = parseFrontmatter<Record<string, unknown>>(raw);
		frontmatter = parsed.frontmatter ?? {};
		body = parsed.body;
	} catch (error) {
		return {
			name,
			description: "",
			diagnostics: [error instanceof Error ? error.message : "Failed to parse prompt template"],
		};
	}
	let description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
	if (!description) {
		const firstLine = body.split("\n").find((line) => line.trim());
		if (firstLine) {
			description = firstLine.length > 60 ? `${firstLine.slice(0, 60)}...` : firstLine;
		}
	}
	const argumentHint =
		typeof frontmatter["argument-hint"] === "string" && frontmatter["argument-hint"].trim()
			? frontmatter["argument-hint"].trim()
			: undefined;
	return { name, description, ...(argumentHint ? { argumentHint } : {}) };
}

function findGlobalContextFile(agentDir: string): { path: string; fileName: string; size: number } | undefined {
	const dir = resolve(agentDir);
	for (const fileName of CONTEXT_CANDIDATES) {
		const candidate = join(dir, fileName);
		try {
			const stats = statSync(candidate);
			if (stats.isFile()) {
				return { path: candidate, fileName, size: stats.size };
			}
		} catch {
			// Candidate missing; check next.
		}
	}
	return undefined;
}

function validateTextForWrite(kind: ManagedResourceKind, text: string): void {
	if (typeof text !== "string") {
		throw new RequestError("bad_request", "Expected text content");
	}
	if (Buffer.byteLength(text, "utf8") > MAX_TEXT_BYTES) {
		throw new RequestError("bad_request", "Resource exceeds 1 MiB size limit");
	}
	if (kind === "context") return;

	let frontmatter: Record<string, unknown>;
	try {
		frontmatter = parseFrontmatter<Record<string, unknown>>(text).frontmatter ?? {};
	} catch (error) {
		throw new RequestError(
			"bad_request",
			`Invalid YAML frontmatter: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (kind === "skill") {
		validateSkillDescription(frontmatter.description);
		if (frontmatter.name !== undefined) {
			if (typeof frontmatter.name !== "string") {
				throw new RequestError("bad_request", "Skill name in frontmatter must be a string");
			}
			validateSkillName(frontmatter.name);
		}
	}
}

async function writeAtomicText(target: string, text: string, version: string): Promise<string> {
	let current = "";
	try {
		current = readFileSync(target, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	if (configVersion(current) !== version) {
		throw new RequestError("conflict", "File changed since it was read");
	}
	await mkdir(dirname(target), { recursive: true });
	const temp = `${target}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, text, "utf8");
		await rename(temp, target);
	} finally {
		await unlink(temp).catch(() => {});
	}
	return configVersion(text);
}

function targetForScope(scope: ResourceScope, cwd: string | undefined): ResourceChangedTarget {
	return scope === "project" ? { scope: "project", cwd: validateCwd(cwd) } : { scope: "global" };
}

function matchResourcePath<T extends { path: string }>(items: readonly T[], rawPath: string): T | undefined {
	const resolved = resolve(rawPath);
	const exact = items.find((item) => resolve(item.path) === resolved);
	if (exact) return exact;
	const canonical = canonicalProjectPath(rawPath);
	return items.find((item) => canonicalProjectPath(item.path) === canonical);
}

function packageSourceMatches(left: string, right: string): boolean {
	if (left === right) return true;
	if (left.startsWith("npm:") && right.startsWith("npm:")) {
		return left.replace(/@[^/@]+$/, "") === right.replace(/@[^/@]+$/, "");
	}
	return false;
}

export class ResourcesStore {
	constructor(
		private readonly agentDir: string,
		private readonly isProjectTrusted: (cwd: string) => boolean,
		private readonly pendingSessions: () => string[],
		private readonly onChanged: (target: ResourceChangedTarget) => Promise<void>,
		private readonly extensionConfig: Pick<ExtensionConfigStore, "list">,
		private readonly getSubagentSettings: () => SubagentSettings,
	) {}

	private globalRoot(): string {
		return canonicalProjectPath(this.agentDir);
	}

	private skillRoots(canonicalCwd?: string) {
		const globalDir = this.globalRoot();
		const rawHome = resolve(userHomeDir());
		const canonHome = canonicalProjectPath(rawHome);
		return {
			globalLocal: join(globalDir, "skills"),
			globalAgents: join(canonHome, ".agents", "skills"),
			globalAgentsRaw: join(rawHome, ".agents", "skills"),
			projectLocal: canonicalCwd ? join(canonicalCwd, ".argon", "skills") : undefined,
			projectAgents: canonicalCwd ? join(canonicalCwd, ".agents", "skills") : undefined,
		};
	}

	private promptRoots(canonicalCwd?: string) {
		const globalDir = this.globalRoot();
		return {
			globalLocal: join(globalDir, "prompts"),
			projectLocal: canonicalCwd ? join(canonicalCwd, ".argon", "prompts") : undefined,
		};
	}

	private listContextFiles(canonicalCwd?: string): ContextFileInfo[] {
		const globalDir = this.globalRoot();
		const globalCanon = canonicalProjectPath(globalDir);

		if (!canonicalCwd) {
			const found = findGlobalContextFile(globalDir);
			return [
				found
					? {
							role: "global",
							path: found.path,
							fileName: found.fileName,
							exists: true,
							editable: true,
							size: found.size,
						}
					: {
							role: "global",
							path: join(globalDir, "AGENTS.md"),
							fileName: "AGENTS.md",
							exists: false,
							editable: true,
						},
			];
		}

		const loaded = loadProjectContextFiles({ cwd: canonicalCwd, agentDir: globalDir });
		let globalEntry: ContextFileInfo | undefined;
		let projectEntry: ContextFileInfo | undefined;
		const ancestors: ContextFileInfo[] = [];

		for (const file of loaded) {
			const dirCanon = canonicalProjectPath(dirname(file.path));
			const infoBase = {
				path: file.path,
				fileName: basename(file.path),
				exists: true,
				size: Buffer.byteLength(file.content, "utf8"),
			};
			if (dirCanon === globalCanon && !globalEntry) {
				globalEntry = { ...infoBase, role: "global", editable: true };
			} else if (dirCanon === canonicalCwd && !projectEntry) {
				projectEntry = { ...infoBase, role: "project", editable: true };
			} else {
				const role: ContextFileRole = "ancestor";
				ancestors.push({ ...infoBase, role, editable: false });
			}
		}

		if (!globalEntry) {
			globalEntry = {
				role: "global",
				path: join(globalDir, "AGENTS.md"),
				fileName: "AGENTS.md",
				exists: false,
				editable: true,
			};
		}
		if (!projectEntry) {
			projectEntry = {
				role: "project",
				path: join(canonicalCwd, "AGENTS.md"),
				fileName: "AGENTS.md",
				exists: false,
				editable: true,
			};
		}
		return [globalEntry, ...ancestors, projectEntry];
	}

	private async resolvePiResources(canonicalCwd?: string) {
		const globalDir = this.globalRoot();
		const effectiveCwd = canonicalCwd ?? globalDir;
		const settingsManager = SettingsManager.create(effectiveCwd, globalDir, {
			projectTrusted: Boolean(canonicalCwd),
		});
		const manager = new DefaultPackageManager({
			cwd: effectiveCwd,
			agentDir: globalDir,
			settingsManager,
			builtinExtensions: BUILTIN_EXTENSION_NAMES,
			commandOutput: "capture",
		});
		const resolved = await manager.resolve(async () => "skip");
		const warnings = (resolved.installFailures ?? []).map((f) => `${f.source}: ${f.message}`);
		for (const diagnostic of settingsManager.drainErrors()) {
			warnings.push(`${diagnostic.path ?? diagnostic.scope}: ${String(diagnostic.error)}`);
		}
		return { resolved, warnings, effectiveCwd };
	}

	private buildSkillInfo(
		resource: ResolvedItem,
		roots: ReturnType<ResourcesStore["skillRoots"]>,
		effectiveCwd: string,
	): ManagedSkillInfo | null {
		const filePath = resolve(resource.path);
		const scope: ResourceScope = resource.metadata.scope === "project" ? "project" : "global";
		const inGlobalAgents =
			isLexicallyWithinDir(roots.globalAgents, filePath) || isLexicallyWithinDir(roots.globalAgentsRaw, filePath);
		let origin: ResourceOrigin;
		if (resource.metadata.origin === "package") {
			origin = "package";
		} else if (resource.metadata.source === "local") {
			origin = "settings";
		} else if (inGlobalAgents || (resource.metadata.baseDir && basename(resource.metadata.baseDir) === ".agents")) {
			origin = "agents";
		} else {
			origin = "local";
		}

		const editable =
			origin === "local"
				? scope === "global"
					? isLexicallyWithinDir(roots.globalLocal, filePath)
					: Boolean(roots.projectLocal && isLexicallyWithinDir(roots.projectLocal, filePath))
				: origin === "agents"
					? scope === "global"
						? inGlobalAgents
						: Boolean(roots.projectAgents && isLexicallyWithinDir(roots.projectAgents, filePath))
					: false;

		const loaded = loadSkills({
			cwd: effectiveCwd,
			agentDir: this.globalRoot(),
			skillPaths: [filePath],
			includeDefaults: false,
		});
		const parsed = loaded.skills[0];
		const diagnostics = loaded.diagnostics.map((d) => d.message);

		let name: string;
		let description: string;
		let disableModelInvocation: boolean;
		let baseDir: string;
		let resolvedPath: string;

		if (parsed) {
			name = parsed.name;
			description = parsed.description;
			disableModelInvocation = parsed.disableModelInvocation;
			baseDir = resolve(parsed.baseDir);
			resolvedPath = resolve(parsed.filePath);
		} else {
			if (!filePath.toLowerCase().endsWith(".md")) return null;
			const isDeclared = basename(filePath) === "SKILL.md";
			resolvedPath = filePath;
			baseDir = dirname(filePath);
			name = isDeclared ? basename(baseDir) : basename(filePath, ".md");
			description = "";
			disableModelInvocation = false;
		}

		const editableRoots = [
			roots.globalLocal,
			roots.globalAgents,
			roots.globalAgentsRaw,
			...(roots.projectLocal ? [roots.projectLocal] : []),
			...(roots.projectAgents ? [roots.projectAgents] : []),
		];
		const skillDir = dirname(resolvedPath);
		const isDirectorySkill =
			basename(resolvedPath) === "SKILL.md" && editableRoots.some((root) => isLexicallyWithinDir(root, skillDir, true));
		const extraFiles = isDirectorySkill ? collectExtraFiles(skillDir) : undefined;

		return {
			path: resolvedPath,
			baseDir,
			name,
			description,
			disableModelInvocation,
			scope,
			origin,
			...(origin === "package" ? { package: resource.metadata.source } : {}),
			enabled: resource.enabled,
			toggleable: true,
			editable,
			deletable: editable,
			isDirectorySkill,
			...(extraFiles && extraFiles.length > 0 ? { extraFiles } : {}),
			...(diagnostics.length > 0 ? { diagnostics } : {}),
		};
	}

	private buildPromptInfo(resource: ResolvedItem, roots: ReturnType<ResourcesStore["promptRoots"]>): ManagedPromptInfo {
		const filePath = resolve(resource.path);
		const scope: ResourceScope = resource.metadata.scope === "project" ? "project" : "global";
		let origin: ManagedPromptInfo["origin"];
		if (resource.metadata.origin === "package") {
			origin = "package";
		} else if (resource.metadata.source === "local") {
			origin = "settings";
		} else {
			origin = "local";
		}

		const editable =
			origin === "local" &&
			(scope === "global"
				? isLexicallyWithinDir(roots.globalLocal, filePath)
				: Boolean(roots.projectLocal && isLexicallyWithinDir(roots.projectLocal, filePath)));

		const summary = parsePromptSummary(filePath);
		return {
			path: filePath,
			name: summary.name,
			description: summary.description,
			...(summary.argumentHint ? { argumentHint: summary.argumentHint } : {}),
			scope,
			origin,
			...(origin === "package" ? { package: resource.metadata.source } : {}),
			enabled: resource.enabled,
			toggleable: true,
			editable,
			deletable: editable,
			...(summary.diagnostics?.length ? { diagnostics: summary.diagnostics } : {}),
		};
	}

	async list(cwd?: string): Promise<ManagedResourcesSnapshot> {
		const canonicalCwd = cwd !== undefined ? validateCwd(cwd) : undefined;
		const globalDir = this.globalRoot();
		const contextFiles = this.listContextFiles(canonicalCwd);
		const { resolved, warnings, effectiveCwd } = await this.resolvePiResources(canonicalCwd);
		const skillRoots = this.skillRoots(canonicalCwd);
		const promptRoots = this.promptRoots(canonicalCwd);

		const skills: ManagedSkillInfo[] = [];
		for (const resource of resolved.skills as ResolvedItem[]) {
			if (!canonicalCwd && resource.metadata.scope !== "user") continue;
			const info = this.buildSkillInfo(resource, skillRoots, effectiveCwd);
			if (info) skills.push(info);
		}
		skills.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));

		const prompts: ManagedPromptInfo[] = [];
		for (const resource of resolved.prompts as ResolvedItem[]) {
			if (!canonicalCwd && resource.metadata.scope !== "user") continue;
			prompts.push(this.buildPromptInfo(resource, promptRoots));
		}
		prompts.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));

		return {
			globalDir,
			...(canonicalCwd
				? {
						projectDir: canonicalCwd,
						projectTrusted: this.isProjectTrusted(canonicalCwd),
					}
				: {}),
			contextFiles,
			skills,
			builtinSkills: listBuiltinSkills((await this.extensionConfig.list()).items, this.getSubagentSettings()),
			prompts,
			warnings,
			pendingSessions: this.pendingSessions(),
		};
	}

	private async findAuthorized(
		kind: ManagedResourceKind,
		rawPath: string,
		cwd?: string,
	): Promise<{
		snapshot: ManagedResourcesSnapshot;
		path: string;
		exists: boolean;
		editable: boolean;
		deletable: boolean;
		scope: ResourceScope;
		isDirectorySkill?: boolean;
	}> {
		if (typeof rawPath !== "string" || !rawPath.trim()) {
			throw new RequestError("bad_request", "Resource path is required");
		}
		const snapshot = await this.list(cwd);
		if (kind === "context") {
			const match = matchResourcePath(snapshot.contextFiles, rawPath);
			if (!match) throw new RequestError("not_found", `Unknown context file: ${rawPath}`);
			return {
				snapshot,
				path: match.path,
				exists: match.exists,
				editable: match.editable,
				deletable: match.editable,
				scope: match.role === "project" ? "project" : "global",
			};
		}
		if (kind === "skill") {
			const builtin = matchResourcePath(snapshot.builtinSkills ?? [], rawPath);
			if (builtin) {
				return {
					snapshot,
					path: builtin.path,
					exists: true,
					editable: false,
					deletable: false,
					scope: "global",
				};
			}
			const match = matchResourcePath(snapshot.skills, rawPath);
			if (!match) throw new RequestError("not_found", `Unknown skill: ${rawPath}`);
			return {
				snapshot,
				path: match.path,
				exists: true,
				editable: match.editable,
				deletable: match.deletable,
				scope: match.scope,
				isDirectorySkill: match.isDirectorySkill,
			};
		}
		const match = matchResourcePath(snapshot.prompts, rawPath);
		if (!match) throw new RequestError("not_found", `Unknown prompt template: ${rawPath}`);
		return {
			snapshot,
			path: match.path,
			exists: true,
			editable: match.editable,
			deletable: match.deletable,
			scope: match.scope,
		};
	}

	async readText(params: { kind: ManagedResourceKind; path: string; cwd?: string }): Promise<ResourceTextResult> {
		const item = await this.findAuthorized(params.kind, params.path, params.cwd);
		if (!item.exists) {
			return {
				path: item.path,
				text: "",
				version: configVersion(""),
				exists: false,
				editable: item.editable,
			};
		}
		const buf = readFileSync(item.path);
		if (buf.byteLength > MAX_TEXT_BYTES) {
			throw new RequestError("bad_request", "Resource exceeds 1 MiB size limit");
		}
		const text = buf.toString("utf8");
		return {
			path: item.path,
			text,
			version: configVersion(text),
			exists: true,
			editable: item.editable,
		};
	}

	async writeText(params: {
		kind: ManagedResourceKind;
		path: string;
		text: string;
		version: string;
		cwd?: string;
	}): Promise<{ path: string; version: string }> {
		validateTextForWrite(params.kind, params.text);
		const item = await this.findAuthorized(params.kind, params.path, params.cwd);
		if (!item.editable) {
			throw new RequestError("bad_request", "This resource is read-only");
		}
		const version = await writeAtomicText(item.path, params.text, params.version);
		await this.onChanged(targetForScope(item.scope, params.cwd));
		return { path: item.path, version };
	}

	async createSkill(params: {
		scope: ResourceScope;
		cwd?: string;
		name: string;
		description: string;
		body: string;
		disableModelInvocation?: boolean;
	}): Promise<{ path: string; version: string }> {
		if (params.scope !== "global" && params.scope !== "project") {
			throw new RequestError("bad_request", "Invalid resource scope");
		}
		const name = validateSkillName(params.name);
		const description = validateSkillDescription(params.description);
		const canonicalCwd = params.scope === "project" ? validateCwd(params.cwd) : undefined;
		const root =
			params.scope === "global" ? join(this.globalRoot(), "skills") : join(canonicalCwd as string, ".argon", "skills");

		const skillDir = join(root, name);
		const singleFile = join(root, `${name}.md`);
		if (existsSync(skillDir) || existsSync(singleFile)) {
			throw new RequestError("conflict", `Skill "${name}" already exists`);
		}

		const targetPath = join(skillDir, "SKILL.md");
		const text = serializeSkillMarkdown({
			name,
			description,
			body: typeof params.body === "string" ? params.body : "",
			disableModelInvocation: params.disableModelInvocation,
		});
		validateTextForWrite("skill", text);
		const version = await writeAtomicText(targetPath, text, configVersion(""));
		await this.onChanged(targetForScope(params.scope, canonicalCwd));
		return { path: targetPath, version };
	}

	async createPrompt(params: {
		scope: ResourceScope;
		cwd?: string;
		name: string;
		description?: string;
		argumentHint?: string;
		body: string;
	}): Promise<{ path: string; version: string }> {
		if (params.scope !== "global" && params.scope !== "project") {
			throw new RequestError("bad_request", "Invalid resource scope");
		}
		const name = validatePromptName(params.name);
		const canonicalCwd = params.scope === "project" ? validateCwd(params.cwd) : undefined;
		const root =
			params.scope === "global"
				? join(this.globalRoot(), "prompts")
				: join(canonicalCwd as string, ".argon", "prompts");

		const targetPath = join(root, `${name}.md`);
		if (existsSync(targetPath)) {
			throw new RequestError("conflict", `Prompt template "${name}" already exists`);
		}

		const text = serializePromptMarkdown({
			description: params.description,
			argumentHint: params.argumentHint,
			body: typeof params.body === "string" ? params.body : "",
		});
		validateTextForWrite("prompt", text);
		const version = await writeAtomicText(targetPath, text, configVersion(""));
		await this.onChanged(targetForScope(params.scope, canonicalCwd));
		return { path: targetPath, version };
	}

	async delete(params: { kind: ManagedResourceKind; path: string; cwd?: string }): Promise<void> {
		const item = await this.findAuthorized(params.kind, params.path, params.cwd);
		if (!item.deletable) {
			throw new RequestError("bad_request", "This resource cannot be deleted");
		}
		if (params.kind === "context") {
			if (!item.exists) {
				throw new RequestError("not_found", `Context file does not exist: ${item.path}`);
			}
			await unlink(item.path);
		} else if (params.kind === "skill" && item.isDirectorySkill) {
			const canonicalCwd = params.cwd !== undefined ? validateCwd(params.cwd) : undefined;
			const roots = this.skillRoots(canonicalCwd);
			const allowedRoots = [
				roots.globalLocal,
				roots.globalAgents,
				roots.globalAgentsRaw,
				...(roots.projectLocal ? [roots.projectLocal] : []),
				...(roots.projectAgents ? [roots.projectAgents] : []),
			];
			const skillDir = dirname(item.path);
			if (!allowedRoots.some((root) => isLexicallyWithinDir(root, skillDir, true))) {
				throw new RequestError("bad_request", "Refusing to delete directory outside skills root");
			}
			const stats = lstatSync(skillDir);
			if (stats.isSymbolicLink()) {
				await unlink(skillDir);
			} else {
				await rm(skillDir, { recursive: true, force: false });
			}
		} else {
			await unlink(item.path);
		}
		await this.onChanged(targetForScope(item.scope, params.cwd));
	}

	async setEnabled(params: {
		kind: "skill" | "prompt";
		path: string;
		scope: ResourceScope;
		cwd?: string;
		enabled: boolean;
	}): Promise<void> {
		if (params.kind !== "skill" && params.kind !== "prompt") {
			throw new RequestError("bad_request", "Invalid resource kind");
		}
		if (params.scope !== "global" && params.scope !== "project") {
			throw new RequestError("bad_request", "Invalid resource scope");
		}
		if (typeof params.enabled !== "boolean") {
			throw new RequestError("bad_request", "enabled must be a boolean");
		}
		const canonicalCwd = params.scope === "project" ? validateCwd(params.cwd) : undefined;
		const { resolved, effectiveCwd } = await this.resolvePiResources(canonicalCwd);
		const list = (params.kind === "skill" ? resolved.skills : resolved.prompts) as ResolvedItem[];
		const match = matchResourcePath(list, params.path);
		if (!match) {
			throw new RequestError("not_found", `Unknown ${params.kind}: ${params.path}`);
		}
		const resourceScope: ResourceScope = match.metadata.scope === "project" ? "project" : "global";
		if (resourceScope !== params.scope) {
			throw new RequestError("bad_request", `Resource belongs to ${resourceScope} scope, not ${params.scope}`);
		}

		const settingsManager = SettingsManager.create(effectiveCwd, this.globalRoot(), {
			projectTrusted: true,
		});
		const arrayKey = params.kind === "skill" ? "skills" : "prompts";
		const settings =
			params.scope === "project" ? settingsManager.getProjectSettings() : settingsManager.getGlobalSettings();

		if (match.metadata.origin === "package") {
			const packages = [...(settings.packages ?? [])];
			const pkgIndex = packages.findIndex((pkg) => {
				const source = typeof pkg === "string" ? pkg : pkg.source;
				return packageSourceMatches(source, match.metadata.source);
			});
			if (pkgIndex === -1) {
				throw new RequestError("not_found", `Package "${match.metadata.source}" not found in ${params.scope} settings`);
			}
			const rawPkg = packages[pkgIndex]!;
			const pkgObj = typeof rawPkg === "string" ? { source: rawPkg } : { ...rawPkg };
			const baseDir = match.metadata.baseDir ?? dirname(match.path);
			const pattern = toPosix(relative(baseDir, match.path));
			const current = [...((pkgObj[arrayKey] as string[] | undefined) ?? [])];
			const isExplicitEmpty =
				rawPkg !== undefined &&
				typeof rawPkg === "object" &&
				Array.isArray(rawPkg[arrayKey]) &&
				rawPkg[arrayKey].length === 0;
			const updated = current.filter((entry) => {
				const stripped =
					entry.startsWith("!") || entry.startsWith("+") || entry.startsWith("-") ? entry.slice(1) : entry;
				return stripped !== pattern;
			});
			if (!params.enabled) {
				updated.push(`-${pattern}`);
			} else if (isExplicitEmpty || updated.some((entry) => !entry.startsWith("+") && !entry.startsWith("-"))) {
				updated.push(`+${pattern}`);
			}
			pkgObj[arrayKey] = updated.length > 0 ? updated : undefined;
			const hasFilters = (["extensions", "skills", "prompts", "themes"] as const).some((k) => pkgObj[k] !== undefined);
			packages[pkgIndex] = hasFilters ? pkgObj : pkgObj.source;
			if (params.scope === "project") {
				settingsManager.setProjectPackages(packages);
			} else {
				settingsManager.setPackages(packages);
			}
		} else {
			const scopeBaseDir = params.scope === "project" ? join(canonicalCwd as string, ".argon") : this.globalRoot();
			const useRelative = Boolean(match.metadata.baseDir && resolve(match.metadata.baseDir) === scopeBaseDir);
			const pattern = useRelative ? toPosix(relative(scopeBaseDir, match.path)) : toPosix(match.path);
			const matchTargets = new Set<string>([
				pattern,
				toPosix(match.path),
				toPosix(relative(match.metadata.baseDir ?? scopeBaseDir, match.path)),
			]);
			if (params.kind === "skill" && basename(match.path) === "SKILL.md") {
				const parentDir = dirname(match.path);
				if (useRelative) {
					matchTargets.add(toPosix(relative(scopeBaseDir, parentDir)));
				}
				matchTargets.add(toPosix(parentDir));
				if (match.metadata.baseDir) {
					matchTargets.add(toPosix(relative(match.metadata.baseDir, parentDir)));
				}
			}

			const current = [...((settings[arrayKey] as string[] | undefined) ?? [])];
			const updated = current.filter((entry) => {
				if (!entry.startsWith("+") && !entry.startsWith("-")) return true;
				return !matchTargets.has(entry.slice(1));
			});
			if (!params.enabled) {
				updated.push(`-${pattern}`);
			} else if (
				updated.some(
					(entry) =>
						entry.startsWith("!") ||
						(!entry.startsWith("+") && !entry.startsWith("-") && (entry.includes("*") || entry.includes("?"))),
				)
			) {
				updated.push(`+${pattern}`);
			}

			if (params.scope === "project") {
				if (params.kind === "skill") settingsManager.setProjectSkillPaths(updated);
				else settingsManager.setProjectPromptTemplatePaths(updated);
			} else {
				if (params.kind === "skill") settingsManager.setSkillPaths(updated);
				else settingsManager.setPromptTemplatePaths(updated);
			}
		}

		await settingsManager.reload();
		await this.onChanged(targetForScope(params.scope, canonicalCwd));
	}
}
