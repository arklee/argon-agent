import { isOpenaiFeaturesMode } from "./openai-features.ts";
import { isTranscriptionSource } from "./transcription.ts";
/**
 * Settings shown in the GUI.
 *
 * - pi settings: a curated, agent-relevant subset read and written through pi's SettingsManager (its
 *   own validation and file locking), using Argon’s private agent directory. Resource lists are read-only.
 * - Argon settings: $ARGON_HOME/settings.json (default permission mode, persisted "always allow" rules).
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
	ArgonProjectSettings,
	ArgonSettings,
	BrowserSettings,
	CustomTranscriptionSettings,
	ImageGenProvider,
	ImageGenSettings,
	ModelRef,
	PermissionMode,
	PermissionRule,
	PiSettings,
	ProjectPiSettings,
	ProjectSettingsInfo,
	ResourceSettings,
	SettingsConfigTarget,
	SubagentSettings,
	ThinkingLevel,
	WebSearchSettings,
} from "@argon/shared";
import { isKnownThinkingLevel, normalizePermissionMode } from "@argon/shared";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import lockfile from "proper-lockfile";
import { configVersion } from "./models-config.ts";
import { shellCommand } from "./permissions.ts";
import { canonicalProjectPath } from "./project-trust.ts";
import { DEFAULT_PROXY_SETTING, parseProxySetting } from "./proxy-setting.ts";
import { RequestError } from "./request-error.ts";
import { validateAllowedDomains } from "./sandbox.ts";
import { effectiveMode, sandboxSupport } from "./sandbox-policy.ts";
import { parseShellEnvironmentSetting } from "./shell-environment-setting.ts";
import { resolveModelShell } from "./shell-spawn.ts";
import { isValidHttpUrl } from "./transcription-services.ts";

type TrustArg = Parameters<SettingsManager["setDefaultProjectTrust"]>[0];

function sources(list: unknown): string[] {
	if (!Array.isArray(list)) return [];
	return list.map((entry) =>
		typeof entry === "string" ? entry : String((entry as { source?: unknown })?.source ?? JSON.stringify(entry)),
	);
}

/** Both session startup and the settings dialog ignore legacy project model defaults (D49). */
export function globalModelDefaults(settings: SettingsManager): void {
	settings.getDefaultProvider = () => settings.getGlobalSettings().defaultProvider;
	settings.getDefaultModel = () => settings.getGlobalSettings().defaultModel;
	settings.getDefaultThinkingLevel = () => settings.getGlobalSettings().defaultThinkingLevel;
}

export function readPiSettings(
	agentDir: string,
	cwd: string | undefined,
): { pi: PiSettings; resources: ResourceSettings[] } {
	const manager = SettingsManager.create(cwd ?? process.cwd(), agentDir);
	globalModelDefaults(manager);
	const provider = manager.getDefaultProvider();
	const model = manager.getDefaultModel();
	const pi: PiSettings = {
		defaultModel: provider && model ? { provider, id: model } : undefined,
		defaultThinkingLevel: manager.getDefaultThinkingLevel(),
		enabledModels: manager.getEnabledModels(),
		steeringMode: manager.getSteeringMode(),
		followUpMode: manager.getFollowUpMode(),
		compaction: manager.getCompactionEnabled(),
		retry: manager.getRetryEnabled(),
		shellPath: manager.getShellPath(),
		shellCommandPrefix: manager.getShellCommandPrefix(),
		imageAutoResize: manager.getImageAutoResize(),
		blockImages: manager.getBlockImages(),
		enableSkillCommands: manager.getEnableSkillCommands(),
		defaultProjectTrust: String(manager.getDefaultProjectTrust()),
	};
	const scope = (name: "global" | "project", settings: Record<string, unknown>, path: string): ResourceSettings => ({
		scope: name,
		path,
		packages: sources(settings.packages),
		extensions: sources(settings.extensions),
		skills: sources(settings.skills),
		prompts: sources(settings.prompts),
	});
	const resources = [
		scope("global", manager.getGlobalSettings() as Record<string, unknown>, join(agentDir, "settings.json")),
	];
	if (cwd) {
		resources.push(
			scope("project", manager.getProjectSettings() as Record<string, unknown>, join(cwd, ".argon", "settings.json")),
		);
	}
	return { pi, resources };
}

/** Apply a partial update to pi's global settings and wait until it is written. */
export async function writePiSettings(agentDir: string, patch: Partial<PiSettings>): Promise<void> {
	const manager = SettingsManager.create(process.cwd(), agentDir);
	if (patch.defaultModel) manager.setDefaultModelAndProvider(patch.defaultModel.provider, patch.defaultModel.id);
	if (isKnownThinkingLevel(patch.defaultThinkingLevel)) manager.setDefaultThinkingLevel(patch.defaultThinkingLevel);
	if ("enabledModels" in patch) manager.setEnabledModels(patch.enabledModels?.length ? patch.enabledModels : undefined);
	if (patch.steeringMode) manager.setSteeringMode(patch.steeringMode);
	if (patch.followUpMode) manager.setFollowUpMode(patch.followUpMode);
	if (patch.compaction !== undefined) manager.setCompactionEnabled(patch.compaction);
	if (patch.retry !== undefined) manager.setRetryEnabled(patch.retry);
	if ("shellPath" in patch) manager.setShellPath(patch.shellPath || undefined);
	if ("shellCommandPrefix" in patch) manager.setShellCommandPrefix(patch.shellCommandPrefix || undefined);
	if (patch.imageAutoResize !== undefined) manager.setImageAutoResize(patch.imageAutoResize);
	if (patch.blockImages !== undefined) manager.setBlockImages(patch.blockImages);
	if (patch.enableSkillCommands !== undefined) manager.setEnableSkillCommands(patch.enableSkillCommands);
	if (patch.defaultProjectTrust) manager.setDefaultProjectTrust(patch.defaultProjectTrust as TrustArg);
	// reload() waits for queued writes before re-reading.
	await manager.reload();
}

// ---------------------------------------------------------------------------
// Project-level pi settings (<cwd>/.argon/settings.json)
// ---------------------------------------------------------------------------

/**
 * Where each project-overridable setting lives in pi's settings JSON. pi's SettingsManager only has
 * project setters for resource lists, so Argon edits the file itself, under the same lock pi uses.
 */
const PROJECT_KEYS: { [K in keyof ProjectPiSettings]-?: readonly string[] } = {
	enabledModels: ["enabledModels"],
	steeringMode: ["steeringMode"],
	followUpMode: ["followUpMode"],
	compaction: ["compaction", "enabled"],
	retry: ["retry", "enabled"],
	shellPath: ["shellPath"],
	shellCommandPrefix: ["shellCommandPrefix"],
	imageAutoResize: ["images", "autoResize"],
	blockImages: ["images", "blockImages"],
	enableSkillCommands: ["enableSkillCommands"],
};

export const PROJECT_SETTING_KEYS = Object.keys(PROJECT_KEYS) as (keyof ProjectPiSettings)[];

/** Project settings file of `cwd` (pi's CONFIG_DIR_NAME is `.argon` in Argon, see decisions D10). */
export function projectSettingsPath(cwd: string): string {
	return join(cwd, ".argon", "settings.json");
}

type Json = Record<string, unknown>;

function getPath(data: Json, path: readonly string[]): unknown {
	let current: unknown = data;
	for (const key of path) {
		if (!current || typeof current !== "object") return undefined;
		current = (current as Json)[key];
	}
	return current;
}

function setPath(data: Json, path: readonly string[], value: unknown): void {
	let current = data;
	for (const key of path.slice(0, -1)) {
		const next = current[key];
		if (!next || typeof next !== "object" || Array.isArray(next)) current[key] = {};
		current = current[key] as Json;
	}
	const last = path.at(-1)!;
	if (value === undefined) delete current[last];
	else current[last] = value;
}

/** Remove `path`, then any parent objects it left empty. */
function unsetPath(data: Json, path: readonly string[]): void {
	setPath(data, path, undefined);
	for (let depth = path.length - 1; depth > 0; depth--) {
		const parent = getPath(data, path.slice(0, depth));
		if (parent && typeof parent === "object" && Object.keys(parent).length === 0) {
			setPath(data, path.slice(0, depth), undefined);
		} else break;
	}
}

function parseSettingsFile(text: string | undefined): Json {
	if (text === undefined || !text.trim()) return {};
	const data = JSON.parse(text.replace(/^\uFEFF/, "")) as unknown;
	if (!data || typeof data !== "object" || Array.isArray(data))
		throw new Error("Settings file must hold a JSON object");
	return data as Json;
}

/** The keys the project file sets, as Argon values. */
export function readProjectSettings(cwd: string, trusted: boolean): ProjectSettingsInfo {
	const path = projectSettingsPath(cwd);
	const info: ProjectSettingsInfo = { cwd, path, values: {}, trusted };
	let data: Json;
	try {
		data = parseSettingsFile(existsSync(path) ? readFileSync(path, "utf8") : undefined);
	} catch (error) {
		return { ...info, error: error instanceof Error ? error.message : String(error) };
	}
	const values: Partial<ProjectPiSettings> = {};
	for (const key of PROJECT_SETTING_KEYS) {
		const value = getPath(data, PROJECT_KEYS[key]);
		if (value !== undefined) (values as Record<string, unknown>)[key] = value;
	}
	return { ...info, values };
}

/** Run `update` on the parsed project file under pi's settings lock and write the result. */
function withProjectFile(cwd: string, update: (data: Json) => void): void {
	const path = projectSettingsPath(cwd);
	if (!existsSync(path)) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "{}\n", { flag: "wx" });
	}
	const release = lockWithRetry(path);
	try {
		const data = parseSettingsFile(readFileSync(path, "utf8"));
		update(data);
		writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, "utf8");
	} finally {
		release();
	}
}

function lockWithRetry(path: string, realpath = false): () => void {
	for (let attempt = 1; ; attempt++) {
		try {
			// Match pi's FileSettingsStorage (`realpath: false`) and FileAuthStorageBackend (`realpath: true`).
			return lockfile.lockSync(path, { realpath });
		} catch (error) {
			if ((error as { code?: string }).code !== "ELOCKED" || attempt >= 10) throw error;
			const until = Date.now() + 20;
			while (Date.now() < until) {
				// pi waits synchronously too; the lock is held only for a read-modify-write.
			}
		}
	}
}

const BOOLEAN_KEYS = new Set(["compaction", "retry", "imageAutoResize", "blockImages", "enableSkillCommands"]);

function checkProjectValue(key: keyof ProjectPiSettings, value: unknown): void {
	const ok =
		key === "enabledModels"
			? Array.isArray(value) && value.every((v) => typeof v === "string")
			: key === "steeringMode" || key === "followUpMode"
				? value === "all" || value === "one-at-a-time"
				: BOOLEAN_KEYS.has(key)
					? typeof value === "boolean"
					: typeof value === "string";
	if (!ok) throw new Error(`Invalid value for ${key}`);
}

export function writeProjectSettings(
	cwd: string,
	set: Partial<ProjectPiSettings> = {},
	unset: readonly (keyof ProjectPiSettings)[] = [],
): void {
	const unknown = [...Object.keys(set), ...unset].filter((key) => !(key in PROJECT_KEYS));
	if (unknown.length > 0) throw new Error(`Not a project setting: ${unknown.join(", ")}`);
	withProjectFile(cwd, (data) => {
		for (const key of unset) unsetPath(data, PROJECT_KEYS[key]);
		for (const [key, value] of Object.entries(set) as [keyof ProjectPiSettings, unknown][]) {
			if (value === undefined) continue;
			checkProjectValue(key, value);
			setPath(data, PROJECT_KEYS[key], value);
		}
	});
}

function settingsTargetPath(agentDir: string, target: SettingsConfigTarget): string {
	if (target.scope === "global") return join(agentDir, "settings.json");
	if (target.scope !== "project" || typeof target.cwd !== "string" || !target.cwd.trim()) {
		throw new RequestError("bad_request", "Project scope requires cwd");
	}
	let isDir = false;
	try {
		isDir = statSync(target.cwd).isDirectory();
	} catch {
		isDir = false;
	}
	if (!isDir) throw new RequestError("bad_request", `Not a directory: ${target.cwd}`);
	return projectSettingsPath(target.cwd);
}

function validateJsonObject(text: string, label: string): void {
	let data: unknown;
	try {
		data = JSON.parse(text.replace(/^\uFEFF/, ""));
	} catch (error) {
		throw new RequestError("bad_request", `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!data || typeof data !== "object" || Array.isArray(data)) {
		throw new RequestError("bad_request", `${label} must hold a JSON object`);
	}
}

function readJsonText(path: string, label: string): { path: string; text: string; version: string; error?: string } {
	const text = existsSync(path) ? readFileSync(path, "utf8") : "";
	let error: string | undefined;
	if (text.trim()) {
		try {
			validateJsonObject(text, label);
		} catch (err) {
			error = err instanceof Error ? err.message : String(err);
		}
	}
	return { path, text, version: configVersion(text), ...(error ? { error } : {}) };
}

function writeJsonText(
	path: string,
	text: string,
	version: string,
	options: { label: string; mode?: number; dirMode?: number; lockRealpath?: boolean },
): { version: string } {
	if (typeof text !== "string") throw new RequestError("bad_request", `Expected ${options.label} text`);
	validateJsonObject(text, options.label);
	let created = false;
	if (!existsSync(path)) {
		if (configVersion("") !== version) {
			throw new RequestError("conflict", `${options.label} changed since it was read`);
		}
		mkdirSync(dirname(path), { recursive: true, mode: options.dirMode });
		try {
			writeFileSync(path, "{}\n", { flag: "wx", mode: options.mode });
			created = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
	}
	const release = lockWithRetry(path, options.lockRealpath);
	try {
		const current = existsSync(path) ? readFileSync(path, "utf8") : "";
		if (!created && configVersion(current) !== version) {
			throw new RequestError("conflict", `${options.label} changed since it was read`);
		}
		writeFileSync(path, text, { encoding: "utf8", mode: options.mode });
	} finally {
		release();
	}
	return { version: configVersion(text) };
}

/** Read pi's global or project settings.json as raw text for the JSON editor. */
export function readSettingsText(
	agentDir: string,
	target: SettingsConfigTarget,
): { path: string; text: string; version: string; error?: string } {
	return readJsonText(settingsTargetPath(agentDir, target), "settings.json");
}

/** Replace pi's global or project settings.json under pi's settings lock. */
export function writeSettingsText(
	agentDir: string,
	target: SettingsConfigTarget,
	text: string,
	version: string,
): { version: string } {
	return writeJsonText(settingsTargetPath(agentDir, target), text, version, {
		label: "settings.json",
		lockRealpath: false,
	});
}

/** Read pi's global auth.json as raw text for the JSON editor. */
export function readAuthText(agentDir: string): { path: string; text: string; version: string; error?: string } {
	return readJsonText(join(agentDir, "auth.json"), "auth.json");
}

/** Replace pi's global auth.json under pi's auth lock (mode 0600). */
export function writeAuthText(agentDir: string, text: string, version: string): { version: string } {
	return writeJsonText(join(agentDir, "auth.json"), text, version, {
		label: "auth.json",
		mode: 0o600,
		dirMode: 0o700,
		lockRealpath: true,
	});
}

// ---------------------------------------------------------------------------
// Argon settings
// ---------------------------------------------------------------------------

function validWindowsShell(value: unknown): value is NonNullable<ArgonSettings["windowsShell"]> {
	return value === "auto" || value === "bash" || value === "powershell";
}
const DEFAULT_ARGON: ArgonSettings = {
	windowsShell: "auto",
	planMode: { enabled: true },
	shellEnvironment: { mode: "login" },
	proxy: { ...DEFAULT_PROXY_SETTING },
	presetsEnabled: true,
	gptApplyPatch: true,
	openaiFeatures: "openai",
	permissions: { defaultMode: "workspace-write", rules: [] },
	sandbox: { allowedDomains: [] },
	subagents: { enableExtensions: true, enableMcp: true, enableSkills: true },
	autoCheckin: false,
	transcriptionSource: "auto",
};

function sanitizeSubagentSettings(raw: unknown): SubagentSettings {
	const base: SubagentSettings = { enableExtensions: true, enableMcp: true, enableSkills: true };
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
	const obj = raw as Record<string, unknown>;
	if (typeof obj.customize === "boolean") base.customize = obj.customize;
	if (typeof obj.enableExtensions === "boolean") base.enableExtensions = obj.enableExtensions;
	if (typeof obj.enableMcp === "boolean") base.enableMcp = obj.enableMcp;
	if (typeof obj.enableSkills === "boolean") base.enableSkills = obj.enableSkills;
	if (
		typeof obj.maxConcurrent === "number" &&
		Number.isInteger(obj.maxConcurrent) &&
		obj.maxConcurrent >= 1 &&
		obj.maxConcurrent <= 32
	)
		base.maxConcurrent = obj.maxConcurrent;
	if (obj.inheritContext === "model" || obj.inheritContext === "always" || obj.inheritContext === "never")
		base.inheritContext = obj.inheritContext;
	if (obj.models && typeof obj.models === "object" && !Array.isArray(obj.models)) {
		const models: Record<string, ModelRef> = {};
		for (const [name, ref] of Object.entries(obj.models as Record<string, unknown>)) {
			if (
				ref &&
				typeof ref === "object" &&
				typeof (ref as { provider?: unknown }).provider === "string" &&
				typeof (ref as { id?: unknown }).id === "string"
			) {
				models[name] = { provider: (ref as ModelRef).provider, id: (ref as ModelRef).id };
			}
		}
		if (Object.keys(models).length > 0) base.models = models;
	}
	if (obj.thinking && typeof obj.thinking === "object" && !Array.isArray(obj.thinking)) {
		const thinking: Record<string, ThinkingLevel> = {};
		for (const [name, level] of Object.entries(obj.thinking as Record<string, unknown>)) {
			const trimmed = typeof level === "string" ? level.trim() : undefined;
			if (isKnownThinkingLevel(trimmed)) thinking[name] = trimmed;
		}
		if (Object.keys(thinking).length > 0) base.thinking = thinking;
	}
	if (Array.isArray(obj.disabled)) {
		const seen = new Set<string>();
		const disabled: string[] = [];
		for (const entry of obj.disabled) {
			if (typeof entry !== "string") continue;
			const trimmed = entry.trim();
			const key = trimmed.toLowerCase();
			if (!trimmed || seen.has(key)) continue;
			seen.add(key);
			disabled.push(trimmed);
		}
		if (disabled.length > 0) base.disabled = disabled;
	}
	return base;
}

function isPermissionRule(value: unknown): value is PermissionRule {
	const rule = value as Partial<PermissionRule> | null | undefined;
	return typeof rule?.tool === "string" && (rule.command === undefined || typeof rule.command === "string");
}

function validatePermissionRules(value: unknown): value is PermissionRule[] {
	return Array.isArray(value) && value.every(isPermissionRule);
}

function projectValues(value: ArgonProjectSettings | null): ArgonProjectSettings {
	const result: ArgonProjectSettings = {};
	const mode = normalizePermissionMode(value?.permissionMode);
	if (mode) result.permissionMode = mode;
	if (value?.mcpServers && typeof value.mcpServers === "object" && !Array.isArray(value.mcpServers)) {
		const entries = Object.entries(value.mcpServers).filter(([, enabled]) => typeof enabled === "boolean");
		if (entries.length) result.mcpServers = Object.fromEntries(entries);
	}
	if (validatePermissionRules(value?.permissionRules)) result.permissionRules = value.permissionRules;
	if (validateAllowedDomains(value?.allowedDomains)) result.allowedDomains = value.allowedDomains;
	return result;
}
/**
 * Clients send the whole merged browser object. An older client (without "browser.modes") only edits the legacy
 * `provider` / `headless`: when one of those changes and `mode` does not, drop the stored `mode` / `autoLaunch` so
 * the legacy edit takes effect (decisions D61).
 */
function mergeBrowserSettings(current: BrowserSettings | undefined, patch: BrowserSettings) {
	const merged = { ...current, ...patch };
	const changed = (key: keyof BrowserSettings) => Object.hasOwn(patch, key) && patch[key] !== current?.[key];
	if ((changed("provider") || changed("headless")) && !changed("mode")) {
		delete merged.mode;
		delete merged.autoLaunch;
	}
	return sanitizeBrowserSettings(merged);
}

function sanitizeBrowserSettings(raw: unknown): BrowserSettings | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const data = raw as Record<string, unknown>;
	const out: BrowserSettings = {};
	if (data.mode === "chrome" || data.mode === "headless" || data.mode === "extension") out.mode = data.mode;
	if (typeof data.autoLaunch === "boolean") out.autoLaunch = data.autoLaunch;
	if (data.provider === "profile" || data.provider === "cdp" || data.provider === "extension") {
		out.provider = data.provider;
	}
	if (typeof data.headless === "boolean") out.headless = data.headless;
	if (typeof data.cdpEndpoint === "string" && data.cdpEndpoint.trim()) out.cdpEndpoint = data.cdpEndpoint.trim();
	if (typeof data.executablePath === "string" && data.executablePath.trim()) {
		out.executablePath = data.executablePath.trim();
	}
	return Object.keys(out).length ? out : undefined;
}
function sanitizeWebSearchSettings(raw: unknown): WebSearchSettings | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const data = raw as Record<string, unknown>;
	const out: WebSearchSettings = {};
	if (typeof data.service === "string" && data.service.trim()) out.service = data.service.trim();
	if (data.mode === "codex" || data.mode === "current" || data.mode === "model" || data.mode === "service")
		out.mode = data.mode;
	if (data.model && typeof data.model === "object" && !Array.isArray(data.model)) {
		const ref = data.model as { provider?: unknown; id?: unknown };
		const provider = typeof ref.provider === "string" ? ref.provider.trim() : "";
		const id = typeof ref.id === "string" ? ref.id.trim() : "";
		if (provider && id) out.model = { provider, id };
	}
	return Object.keys(out).length ? out : undefined;
}
function sanitizeCustomTranscriptionSettings(raw: unknown): CustomTranscriptionSettings | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const data = raw as Record<string, unknown>;
	const out: CustomTranscriptionSettings = {};
	if (typeof data.baseUrl === "string" && isValidHttpUrl(data.baseUrl)) out.baseUrl = data.baseUrl.trim();
	if (typeof data.model === "string" && data.model.trim()) out.model = data.model.trim();
	return Object.keys(out).length ? out : undefined;
}
function isImageGenProvider(v: unknown): v is ImageGenProvider {
	return v === "auto" || v === "openai-codex" || v === "openai";
}
function sanitizeImageGenSettings(raw: unknown): ImageGenSettings | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const data = raw as Record<string, unknown>;
	const out: ImageGenSettings = {};
	if (isImageGenProvider(data.provider)) out.provider = data.provider;
	if (typeof data.model === "string" && data.model.trim()) out.model = data.model.trim();
	return Object.keys(out).length ? out : undefined;
}

export class ArgonSettingsStore {
	private readonly projects = new Map<string, ArgonProjectSettings>();
	private current: ArgonSettings = DEFAULT_ARGON;
	private readonly path: string;
	private writes: Promise<void> = Promise.resolve();
	private legacyDefaultToolPresetValue?: string;

	legacyDefaultToolPreset(): string | undefined {
		return this.legacyDefaultToolPresetValue;
	}

	constructor(
		readonly argonHome: string,
		/** ARGON_PERMISSION_MODE, when set, wins over the stored default. */
		private readonly envMode?: PermissionMode,
		readonly support = sandboxSupport(),
	) {
		this.path = join(argonHome, "settings.json");
		this.current = {
			...DEFAULT_ARGON,
			permissions: { ...DEFAULT_ARGON.permissions, defaultMode: effectiveMode("workspace-write", support) },
		};
	}

	async load(): Promise<void> {
		this.projects.clear();
		try {
			const data = JSON.parse(await readFile(this.path, "utf8")) as Partial<ArgonSettings> & {
				defaultToolPreset?: unknown;
				projects?: Record<string, ArgonProjectSettings>;
			};

			for (const [cwd, value] of Object.entries(data.projects ?? {})) {
				const project = projectValues(value);
				if (Object.keys(project).length) this.projects.set(canonicalProjectPath(cwd), project);
			}
			const permissions = (data.permissions ?? {}) as Partial<ArgonSettings["permissions"]>;
			this.legacyDefaultToolPresetValue =
				typeof data.defaultToolPreset === "string" && data.defaultToolPreset.trim()
					? data.defaultToolPreset.trim()
					: undefined;
			this.current = {
				windowsShell: validWindowsShell(data.windowsShell) ? data.windowsShell : "auto",
				planMode: { enabled: typeof data.planMode?.enabled === "boolean" ? data.planMode.enabled : true },
				shellEnvironment: parseShellEnvironmentSetting(data.shellEnvironment) ?? { mode: "login" },
				proxy: parseProxySetting(data.proxy) ?? { ...DEFAULT_PROXY_SETTING },
				presetsEnabled: typeof data.presetsEnabled === "boolean" ? data.presetsEnabled : true,
				gptApplyPatch: typeof data.gptApplyPatch === "boolean" ? data.gptApplyPatch : true,
				openaiFeatures: isOpenaiFeaturesMode(data.openaiFeatures) ? data.openaiFeatures : "openai",
				sandbox: {
					allowedDomains: validateAllowedDomains(data.sandbox?.allowedDomains) ? data.sandbox.allowedDomains : [],
				},
				permissions: {
					defaultMode: effectiveMode(
						normalizePermissionMode(permissions.defaultMode) ?? "workspace-write",
						this.support,
					),
					rules: Array.isArray(permissions.rules) ? permissions.rules.filter(isPermissionRule) : [],
				},
				subagents: sanitizeSubagentSettings(data.subagents),
				browser: sanitizeBrowserSettings(data.browser),
				webSearch: sanitizeWebSearchSettings(data.webSearch),
				autoCheckin: typeof data.autoCheckin === "boolean" ? data.autoCheckin : false,
				transcriptionSource: isTranscriptionSource(data.transcriptionSource) ? data.transcriptionSource : "auto",
				transcriptionCustom: sanitizeCustomTranscriptionSettings(data.transcriptionCustom),
				imageGen: sanitizeImageGenSettings(data.imageGen),
				...(typeof data.folderlessRoot === "string" && data.folderlessRoot.trim()
					? { folderlessRoot: data.folderlessRoot.trim() }
					: {}),
			};
		} catch {
			this.current = {
				...DEFAULT_ARGON,
				permissions: { ...DEFAULT_ARGON.permissions, defaultMode: effectiveMode("workspace-write", this.support) },
			};
		}
		if (this.current.subagents?.customize === undefined) {
			const settings = this.current.subagents ?? {};
			let hasFiles = false;
			try {
				hasFiles = (await readdir(join(this.argonHome, "agent", "agents"), { withFileTypes: true })).some(
					(entry) => entry.isFile() && entry.name.endsWith(".md"),
				);
			} catch {
				/* Optional directory. */
			}
			const customize =
				hasFiles ||
				!!Object.keys(settings.models ?? {}).length ||
				!!Object.keys(settings.thinking ?? {}).length ||
				!!settings.disabled?.length ||
				[settings.enableExtensions, settings.enableMcp, settings.enableSkills].includes(false);
			await mkdir(dirname(this.path), { recursive: true });
			await this.update({ subagents: { ...settings, customize } });
		}
	}

	get(shellPath?: string): ArgonSettings {
		if (process.platform !== "win32") return { ...this.current };
		// Internal readers of unrelated settings shouldn't search PATH on every call.
		const { windowsShell } = this.current;
		return {
			...this.current,
			get windowsShellResolved() {
				return resolveModelShell({ windowsShell, shellPath }).kind;
			},
		};
	}

	get defaultPermissionMode(): PermissionMode {
		return effectiveMode(this.envMode ?? this.current.permissions.defaultMode, this.support);
	}

	async update(patch: Partial<ArgonSettings>): Promise<void> {
		if (patch.windowsShell !== undefined && !validWindowsShell(patch.windowsShell))
			throw new RequestError("bad_request", "Invalid windowsShell");
		const { windowsShellResolved: _ignored, ...input } = patch;
		if (patch.planMode !== undefined && (!patch.planMode || typeof patch.planMode.enabled !== "boolean"))
			throw new RequestError("bad_request", "Invalid planMode setting");
		if (
			patch.subagents?.maxConcurrent !== undefined &&
			(!Number.isInteger(patch.subagents.maxConcurrent) ||
				patch.subagents.maxConcurrent < 1 ||
				patch.subagents.maxConcurrent > 32)
		)
			throw new RequestError("bad_request", "Invalid subagents maxConcurrent");
		if (
			patch.subagents?.inheritContext !== undefined &&
			!["model", "always", "never"].includes(patch.subagents.inheritContext)
		)
			throw new RequestError("bad_request", "Invalid subagents inheritContext");
		const shellEnvironment =
			patch.shellEnvironment === undefined
				? this.current.shellEnvironment
				: parseShellEnvironmentSetting(patch.shellEnvironment);
		if (!shellEnvironment) throw new RequestError("bad_request", "Invalid shellEnvironment");
		const proxy =
			patch.proxy === undefined ? (this.current.proxy ?? { ...DEFAULT_PROXY_SETTING }) : parseProxySetting(patch.proxy);
		if (!proxy) throw new RequestError("bad_request", "Invalid proxy setting (must use http:// or https://)");
		if (patch.openaiFeatures !== undefined && !isOpenaiFeaturesMode(patch.openaiFeatures))
			throw new Error("Invalid openaiFeatures");
		if (patch.gptApplyPatch !== undefined && typeof patch.gptApplyPatch !== "boolean")
			throw new Error("Invalid gptApplyPatch");
		if (patch.presetsEnabled !== undefined && typeof patch.presetsEnabled !== "boolean")
			throw new Error("Invalid presetsEnabled");
		if (patch.permissions?.defaultMode !== undefined && !normalizePermissionMode(patch.permissions.defaultMode))
			throw new RequestError("bad_request", "Invalid permissions defaultMode");
		if (patch.permissions?.rules !== undefined && !validatePermissionRules(patch.permissions.rules))
			throw new Error("Invalid permissions rules");
		if (patch.sandbox && !validateAllowedDomains(patch.sandbox.allowedDomains))
			throw new Error("Invalid sandbox allowedDomains");
		if (patch.autoCheckin !== undefined && typeof patch.autoCheckin !== "boolean")
			throw new Error("Invalid autoCheckin");
		if (patch.transcriptionSource !== undefined && !isTranscriptionSource(patch.transcriptionSource))
			throw new RequestError("bad_request", "Invalid transcriptionSource");
		if (patch.transcriptionCustom !== undefined) {
			if (
				!patch.transcriptionCustom ||
				typeof patch.transcriptionCustom !== "object" ||
				Array.isArray(patch.transcriptionCustom)
			)
				throw new RequestError("bad_request", "Invalid transcriptionCustom");
			if (
				patch.transcriptionCustom.baseUrl !== undefined &&
				(typeof patch.transcriptionCustom.baseUrl !== "string" ||
					(patch.transcriptionCustom.baseUrl.trim() !== "" && !isValidHttpUrl(patch.transcriptionCustom.baseUrl)))
			) {
				throw new RequestError("bad_request", "Invalid transcriptionCustom.baseUrl");
			}
			if (patch.transcriptionCustom.model !== undefined && typeof patch.transcriptionCustom.model !== "string") {
				throw new RequestError("bad_request", "Invalid transcriptionCustom.model");
			}
		}
		if (patch.folderlessRoot !== undefined && typeof patch.folderlessRoot !== "string")
			throw new RequestError("bad_request", "Invalid folderlessRoot");
		if (patch.imageGen !== undefined) {
			if (!patch.imageGen || typeof patch.imageGen !== "object" || Array.isArray(patch.imageGen)) {
				throw new RequestError("bad_request", "Invalid imageGen");
			}
			if (patch.imageGen.provider !== undefined && !isImageGenProvider(patch.imageGen.provider)) {
				throw new RequestError("bad_request", "Invalid imageGen.provider");
			}
			if (patch.imageGen.model !== undefined && typeof patch.imageGen.model !== "string") {
				throw new RequestError("bad_request", "Invalid imageGen.model");
			}
		}
		this.current = {
			...this.current,
			...input,
			windowsShell: patch.windowsShell ?? this.current.windowsShell,
			shellEnvironment,
			proxy,
			presetsEnabled: patch.presetsEnabled ?? this.current.presetsEnabled ?? true,
			permissions: { ...this.current.permissions, ...patch.permissions },
			subagents:
				patch.subagents === undefined
					? this.current.subagents
					: sanitizeSubagentSettings({ ...this.current.subagents, ...patch.subagents }),
			browser:
				patch.browser === undefined ? this.current.browser : mergeBrowserSettings(this.current.browser, patch.browser),
			webSearch:
				patch.webSearch === undefined
					? this.current.webSearch
					: sanitizeWebSearchSettings({ ...this.current.webSearch, ...patch.webSearch }),
			autoCheckin: patch.autoCheckin ?? this.current.autoCheckin ?? false,
			transcriptionSource: patch.transcriptionSource ?? this.current.transcriptionSource ?? "auto",
			transcriptionCustom:
				patch.transcriptionCustom === undefined
					? this.current.transcriptionCustom
					: sanitizeCustomTranscriptionSettings({ ...this.current.transcriptionCustom, ...patch.transcriptionCustom }),
			imageGen:
				patch.imageGen === undefined
					? this.current.imageGen
					: sanitizeImageGenSettings({ ...this.current.imageGen, ...patch.imageGen }),
		};
		if (patch.folderlessRoot !== undefined) {
			const trimmed = patch.folderlessRoot.trim();
			if (trimmed) this.current.folderlessRoot = trimmed;
			else delete this.current.folderlessRoot;
		}
		await this.save();
	}

	getProject(cwd: string) {
		return structuredClone(this.projects.get(canonicalProjectPath(cwd)) ?? {});
	}

	permissionModeFor(cwd: string) {
		return effectiveMode(
			this.envMode ?? this.getProject(cwd).permissionMode ?? this.current.permissions.defaultMode,
			this.support,
		);
	}

	allowedDomainsFor(cwd?: string): string[] {
		const global = this.current.sandbox.allowedDomains;
		const project = cwd === undefined ? undefined : this.projects.get(canonicalProjectPath(cwd))?.allowedDomains;
		return project ? [...global, ...project] : global;
	}

	async updateProject(cwd: string, set: ArgonProjectSettings = {}, unset: (keyof ArgonProjectSettings)[] = []) {
		if (!cwd?.trim()) throw new Error("cwd is required");
		if (set.permissionMode !== undefined && !normalizePermissionMode(set.permissionMode))
			throw new Error("Invalid permissionMode");
		if (
			set.mcpServers !== undefined &&
			(!set.mcpServers ||
				typeof set.mcpServers !== "object" ||
				Array.isArray(set.mcpServers) ||
				Object.values(set.mcpServers).some((enabled) => typeof enabled !== "boolean"))
		)
			throw new Error("mcpServers must map names to booleans");
		if (set.permissionRules !== undefined && !validatePermissionRules(set.permissionRules))
			throw new Error("Invalid permissionRules");
		if (set.allowedDomains !== undefined && !validateAllowedDomains(set.allowedDomains))
			throw new Error("Invalid sandbox allowedDomains");
		const key = canonicalProjectPath(cwd);
		const existing = this.getProject(key);
		for (const field of unset) delete existing[field];
		const next = projectValues({ ...existing, ...set });
		if (Object.keys(next).length) this.projects.set(key, structuredClone(next));
		else this.projects.delete(key);
		await this.save();
	}

	private async save() {
		const data = `${JSON.stringify({ ...this.current, projects: Object.fromEntries(this.projects) }, null, 2)}\n`;
		const write = this.writes
			.catch(() => {})
			.then(async () => {
				const tmp = `${this.path}.tmp`;
				await writeFile(tmp, data, { mode: 0o600 });
				await rename(tmp, this.path);
			});
		this.writes = write;
		await write;
	}

	async addAllowedDomain(host: string): Promise<void> {
		const domains = this.current.sandbox.allowedDomains;
		if (!domains.includes(host)) await this.update({ sandbox: { allowedDomains: [...domains, host] } });
	}

	async addRule(rule: PermissionRule): Promise<void> {
		const rules = this.current.permissions.rules;
		if (rules.some((r) => r.tool === rule.tool && r.command === rule.command)) return;
		await this.update({ permissions: { ...this.current.permissions, rules: [...rules, rule] } });
	}

	allows(toolName: string, input: unknown, cwd?: string): boolean {
		if (toolName === "write_stdin") return false;
		const shell = SHELL_TOOLS.has(toolName);
		const command = shell ? ruleCommand(toolName, input) : undefined;
		// "npm test && rm -rf ~" starts with "npm test ": never let a prefix rule cover a compound command.
		if (command !== undefined && SHELL_META.test(command)) return false;
		const matches = (rule: PermissionRule) => {
			if (rule.tool !== toolName) return false;
			if (rule.command === undefined) return !shell;
			return command !== undefined && (command === rule.command || command.startsWith(`${rule.command} `));
		};
		return (
			this.current.permissions.rules.some(matches) ||
			(cwd !== undefined && this.projects.get(canonicalProjectPath(cwd))?.permissionRules?.some(matches) === true)
		);
	}
}

/** Chaining, pipes, redirection, substitution, subshells, newlines. */
const SHELL_META = /[;&|`$<>()\n]/;

const SHELL_TOOLS = new Set(["bash", "powershell", "exec_command"]);

function ruleCommand(toolName: string, input: unknown): string | undefined {
	if (toolName === "exec_command") {
		const args = input as { workdir?: unknown; sandbox_permissions?: unknown } | undefined;
		// Prefixes never authorize elevation or a caller-selected execution directory.
		if (
			args?.workdir !== undefined ||
			(args?.sandbox_permissions !== undefined && args.sandbox_permissions !== "use_default")
		)
			return undefined;
	}
	return shellCommand(toolName, input)?.trim();
}

/**
 * The rule "Always allow" proposes. Shell tools: program plus subcommand ("npm test", "git status") unless
 * the command chains or substitutes (then nothing is suggested: too easy to over-allow). Others: the tool.
 */
export function suggestRule(toolName: string, input: unknown): PermissionRule | undefined {
	if (toolName === "write_stdin") return undefined;
	if (!SHELL_TOOLS.has(toolName)) return { tool: toolName };
	const command = ruleCommand(toolName, input);
	if (!command || SHELL_META.test(command)) return undefined;
	const [program, sub] = command.split(/\s+/);
	if (!program) return undefined;
	const withSub = sub && /^[a-z][\w:-]*$/i.test(sub) ? `${program} ${sub}` : program;
	return { tool: toolName, command: withSub };
}
