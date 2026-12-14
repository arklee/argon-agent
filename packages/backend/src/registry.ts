/**
 * Registry of loaded sessions plus backend-wide pi services (shared ModelRuntime).
 */

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile, rm, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
	AgentConfig,
	ArgonSettings,
	AvailableToolInfo,
	GlobalEvent,
	MethodParams,
	MethodResult,
	ModelInfo,
	ModelRef,
	Notice,
	PiSettings,
	ProjectPiSettings,
	ProjectPrefs,
	SandboxSupport,
	SessionSummary,
	SettingsConfigTarget,
	SubagentInfo,
	SubagentPresetInput,
	ThinkingLevel,
} from "@argon/shared";
import { ModelsError } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/compat";
import {
	type DefaultProjectTrust,
	getAgentDir,
	ModelRuntime,
	ProjectTrustStore,
	resolveModelScopeWithDiagnostics,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { AccountPoolPicker } from "./account-pool.ts";
import { AccountRegistry, baseProviderOf } from "./accounts.ts";
import { AuthFlows } from "./auth-flows.ts";
import { AutoCheckin } from "./auto-checkin.ts";
import { CODEX_TOOLS_SUPPORTED } from "./codex-support.ts";
import { ExtensionConfigStore } from "./extension-config.ts";
import { FolderlessDirs } from "./folderless.ts";
import { GitWatcher } from "./git.ts";
import { GlobalExtensionHost } from "./global-extension-host.ts";
import { configureHttpDispatcher, getProxyStatus } from "./http-proxy.ts";
import { createLogger } from "./log.ts";
import { MODEL_FEATURES, toolFeature } from "./model-features.ts";
import { hasProviderCredentials, OnboardingStore } from "./onboarding.ts";
import { BUILTIN_PRESETS } from "./presets.ts";
import { notificationTarget, SessionNotifications } from "./system-notifications.ts";
import { supportsNativeWebSearch } from "./web-search/index.ts";

const log = createLogger("registry");
const MODEL_CATALOG_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;
const MODEL_CATALOG_REFRESH_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

import { MagpieHost } from "./magpie-host.ts";
import {
	type ExtensionSessionHost,
	ManagedSession,
	type SessionTarget,
	type SubagentRuntimeOptions,
} from "./managed-session.ts";
import { McpConfigStore } from "./mcp-config.ts";
import { ModelPrefs } from "./model-prefs.ts";
import { ModelsConfigStore } from "./models-config.ts";
import { PackageManagement } from "./package-management.ts";
import {
	canonicalProjectPath,
	projectTrustParent,
	resolveProjectTrust,
	resolveProjectTrustWithExtensions,
} from "./project-trust.ts";
import { RequestError } from "./request-error.ts";
import { ResourcesStore } from "./resources.ts";
import { sandboxFor } from "./sandbox.ts";
import { SearchTools } from "./search-tools.ts";
import { capFirstMessage, SessionIndex } from "./session-index.ts";
import { SessionPrefs } from "./session-prefs.ts";
import {
	type ArgonSettingsStore,
	readAuthText,
	readPiSettings,
	readProjectSettings,
	readSettingsText,
	writeAuthText,
	writePiSettings,
	writeProjectSettings,
	writeSettingsText,
} from "./settings.ts";
import { effectiveSubagentSettings, exportBuiltinAgents } from "./subagent/agents.ts";
import {
	deleteUserAgent,
	discoverAgents,
	isBuiltinAgentName,
	isSubagentSessionPath,
	saveUserAgent,
	toSubagentInfo,
} from "./subagent/index.ts";
import { AgentConfigStore, BUILTIN_MODES } from "./tool-presets.ts";
import { listSessionFiles, UploadsGc } from "./uploads-gc.ts";

/** Fallback tool list used when editing presets before any session is open (D29). */
const FALLBACK_TOOLS: readonly AvailableToolInfo[] = [
	...(CODEX_TOOLS_SUPPORTED
		? [
				{ name: "exec_command", description: "Run a shell command" },
				{ name: "write_stdin", description: "Poll or stop a running command" },
				{ name: "view_image", description: "View a local image" },
			].map((tool): AvailableToolInfo => ({ ...tool, source: "builtin", exposure: "direct", defaultActive: false }))
		: []),
	{ name: "read", description: "Read file contents", source: "builtin", exposure: "direct", defaultActive: true },
	{
		name: "edit",
		feature: "edit",
		description: "Edit an existing file",
		source: "builtin",
		exposure: "direct",
		defaultActive: true,
	},
	{
		name: "write",
		feature: "edit",
		description: "Create or overwrite a file",
		source: "builtin",
		exposure: "direct",
		defaultActive: true,
	},
	{ name: "bash", description: "Run shell commands", source: "builtin", exposure: "direct", defaultActive: true },
	{ name: "grep", description: "Search file contents", source: "builtin", exposure: "direct", defaultActive: true },
	{ name: "find", description: "Find files by pattern", source: "builtin", exposure: "direct", defaultActive: true },
	{ name: "ls", description: "List directory contents", source: "builtin", exposure: "direct", defaultActive: true },
	{
		name: "apply_patch",
		feature: "edit",
		description: "Apply unified file patches",
		source: "builtin",
		exposure: "direct",
		defaultActive: false,
	},
	{
		name: "ask",
		description: "Ask the user clarifying questions",
		source: "builtin",
		exposure: "model-only",
		defaultActive: true,
	},
	{
		name: "browser",
		description: "Control a browser for web tasks",
		source: "builtin",
		exposure: "direct",
		defaultActive: true,
	},
	{
		name: "subagent",
		description: "Delegate tasks to subagents",
		source: "builtin",
		exposure: "direct",
		defaultActive: true,
	},
	{
		name: "codemode",
		description: "Execute scripts composing tools",
		source: "builtin",
		exposure: "model-only",
		defaultActive: false,
	},
	{
		name: "exec",
		description: "Execute JavaScript or TypeScript in a persistent session VM",
		source: "builtin",
		exposure: "model-only",
		defaultActive: false,
	},
	{
		name: "wait",
		description: "Wait for or terminate a yielded exec cell",
		source: "builtin",
		exposure: "model-only",
		defaultActive: false,
	},
	{
		name: "run_code",
		description: "Execute TypeScript programs calling SDK-bound tools",
		source: "builtin",
		exposure: "model-only",
		defaultActive: false,
	},
];

/** pi's session directory (bootstrap.ts points PI_CODING_AGENT_SESSION_DIR at Argon's). */
function sessionsDir(): string {
	return process.env.PI_CODING_AGENT_SESSION_DIR || join(getAgentDir(), "sessions");
}

function isInside(parent: string, child: string): boolean {
	const path = relative(parent, child);
	return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

export interface RegistryOptions {
	agentDir: string;
	/** Argon's own state directory (project preferences live here). */
	argonHome: string;
	settings: ArgonSettingsStore;
	/** The user's documents directory (ARGON_DOCUMENTS_DIR), for the default folderless root (D53). */
	documentsDir?: string;
	/** Defaults to enabled outside Vitest. Tests can opt in with a stubbed ModelRuntime. */
	backgroundModelCatalogRefresh?: boolean;
	/** Grace period for unwatched, persisted sessions. Non-positive values disable idle unloading. */
	idleUnloadMs?: number;
}

export class SessionRegistry {
	private readonly sessions = new Map<string, ManagedSession>();
	private readonly unloading = new Map<ManagedSession, Promise<void>>();
	private readonly idleUnloadMs: number;
	private readonly idleUnloadTimers = new Map<ManagedSession, NodeJS.Timeout>();
	/** Finished subagent sessions waiting for their last inspecting client to detach before unloading. */
	private readonly releasableSubagents = new Set<string>();
	/** In-flight opens keyed by session path, so concurrent opens share one load. */
	private readonly opening = new Map<string, Promise<ManagedSession>>();
	readonly gitWatcher = new GitWatcher((event) => this.broadcast(event));
	private readonly globalListeners = new Set<(event: GlobalEvent) => void>();
	private readonly projectTrustStore: ProjectTrustStore;
	private readonly sessionTrustDecisions = new Map<string, boolean>();
	private readonly uploadsGc: UploadsGc;
	private readonly sessionIndex = new SessionIndex(sessionsDir());
	private readonly prefs: SessionPrefs;
	/** Folderless sessions' directories (decisions D53). */
	readonly folderless: FolderlessDirs;
	private readonly modelPrefs: ModelPrefs;
	private trustRevision = 0;
	private disposed = false;
	private folderlessSweep?: Promise<void>;
	private catalogRefresh?: Promise<MethodResult<"models.refreshCatalog">>;
	private manualCatalogRefresh?: Promise<MethodResult<"models.refreshCatalog">>;
	private catalogRefreshController?: AbortController;
	private catalogRefreshTimer?: ReturnType<typeof setInterval>;

	readonly magpie: MagpieHost;
	readonly autoCheckin: AutoCheckin;
	readonly globalExtensions: GlobalExtensionHost;
	readonly extensionConfig: ExtensionConfigStore;
	readonly packages: PackageManagement;
	private resourceUsers = 0;
	private packageReservation = false;
	readonly searchTools: SearchTools;
	readonly mcpConfig: McpConfigStore;
	readonly resources: ResourcesStore;
	readonly modelsConfig: ModelsConfigStore;
	readonly agentConfig: AgentConfigStore;
	readonly onboarding: OnboardingStore;
	readonly auth: AuthFlows;
	readonly accounts: AccountRegistry;
	readonly accountPool: AccountPoolPicker;

	private constructor(
		private readonly options: RegistryOptions,
		readonly modelRuntime: ModelRuntime,
	) {
		this.idleUnloadMs = options.idleUnloadMs ?? (process.env.VITEST === "true" ? 0 : 5 * 60_000);
		this.searchTools = new SearchTools(options.argonHome, options.agentDir, (status) =>
			this.broadcast({ type: "tools_status", status }),
		);
		void this.searchTools.start().catch((error) => log.warn("Search tool startup", error));
		this.globalExtensions = new GlobalExtensionHost({
			onNotification: (notice) => this.notify({ ...notice, scope: "global" }),
			agentDir: options.agentDir,
			modelRuntime,
			broadcast: (event) => this.broadcast(event),
		});
		void this.globalExtensions.start();
		this.projectTrustStore = new ProjectTrustStore(options.agentDir);
		this.extensionConfig = new ExtensionConfigStore(options.agentDir);
		this.agentConfig = new AgentConfigStore(options.argonHome);
		this.onboarding = new OnboardingStore(options.argonHome);
		this.packages = new PackageManagement(
			options.agentDir,
			{
				reserve: () => {
					if (
						this.packageReservation ||
						this.resourceUsers ||
						this.unloading.size ||
						[...this.sessions.values()].some((s) => !s.canChangePackages)
					)
						throw new RequestError(
							"conflict",
							"Wait for all conversations and configuration changes to finish before managing packages",
						);
					this.packageReservation = true;
					return () => {
						this.packageReservation = false;
					};
				},
				reload: () => this.reloadExtensions(),
				changed: () => this.broadcast({ type: "packages_changed" }),
			},
			{
				bunForPackages: () => this.magpie.bunForPackages(),
				ensureManagedBun: (progress) => this.magpie.ensureManagedBun(progress),
			},
		);
		this.prefs = new SessionPrefs(options.argonHome);
		this.folderless = new FolderlessDirs({
			argonHome: options.argonHome,
			documentsDir: options.documentsDir,
			configuredRoot: () => options.settings.get().folderlessRoot,
			projects: async () => (await this.listProjects()).map((project) => project.cwd),
		});
		this.modelPrefs = new ModelPrefs(options.argonHome);
		const sessions = this.sessions;
		const unloading = this.unloading;
		this.uploadsGc = new UploadsGc({
			uploadsRoot: join(options.argonHome, "uploads"),
			listSessionFiles: async () => {
				const listed = await this.sessionIndex.list({ forCleanup: true });
				const files = await listSessionFiles(sessionsDir());
				// Sessions pi's listing does not cover: projects with their own `sessionDir`, and session
				// files opened from elsewhere (e.g. by an extension's switchSession).
				for (const dir of await this.projectSessionDirs(listed.map((info) => info.cwd))) {
					files.push(...(await listSessionFiles(dir)));
				}
				await this.prefs.pruneExternalSessions();
				return [...files, ...listed.map((info) => info.path), ...this.prefs.externalSessions()];
			},
			*memoryReferences() {
				for (const session of sessions.values()) yield session.uploadReferenceText();
				for (const session of unloading.keys()) yield session.uploadReferenceText();
			},
		});
		this.uploadsGc.start();
		// Before any session loads: a magpie-pi extension from the user's pi packages must stay
		// inactive in this process (magpie runs once, backend-wide; see magpie-host.ts).
		process.env.MAGPIE_PI_EMBEDDED = "1";
		this.magpie = new MagpieHost(
			modelRuntime,
			options.argonHome,
			(status) => this.broadcast({ type: "plugins_status", status }),
			() => {
				this.accounts?.sync();
				this.notifyProvidersChanged();
				this.autoCheckin.triggerSoon(2_000);
			},
		);
		this.autoCheckin = new AutoCheckin({
			argonHome: options.argonHome,
			isEnabled: () => options.settings.get().autoCheckin === true,
			listEligibleProviders: () =>
				this.magpie.checkinProviderIds().filter((id) => this.modelRuntime.getProviderAuthStatus(id).configured),
			checkinProvider: (providerId) => this.magpie.checkin(providerId),
			onChanged: () => this.broadcast({ type: "providers_changed" }),
		});
		this.autoCheckin.start();
		this.mcpConfig = new McpConfigStore(
			options.agentDir,
			(cwd) => this.isProjectTrusted(cwd),
			async (target, reload) => {
				this.broadcast({ type: "mcp_config_changed" });
				if (!reload) return;
				const path = target.scope === "project" ? canonicalProjectPath(target.cwd) : undefined;
				await Promise.all(
					[...this.sessions.values()]
						.filter((s) => !path || canonicalProjectPath(s.snapshot().state.cwd) === path)
						.map((s) => s.refreshProjectTrust(true)),
				);
			},
		);
		this.resources = new ResourcesStore(
			options.agentDir,
			(cwd) => this.isProjectTrusted(cwd),
			() => [...this.sessions.values()].filter((s) => s.configRefreshPending).map((s) => s.sessionId),
			async (target) => {
				this.broadcast({ type: "resources_changed" });
				const targetCwd = target.scope === "project" ? canonicalProjectPath(target.cwd) : undefined;
				const updates = [...this.sessions.values()]
					.filter((session) => {
						if (!targetCwd) return true;
						const child = relative(targetCwd, canonicalProjectPath(session.snapshot().state.cwd));
						return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
					})
					.map((session) => session.refreshProjectTrust(true));
				const results = await Promise.allSettled(updates);
				this.broadcast({ type: "resources_changed" });
				for (const result of results) {
					if (result.status === "rejected") log.warn("Failed to reload session after resource change", result.reason);
				}
			},
			this.extensionConfig,
			() => options.settings.get().subagents ?? {},
		);
		this.accounts = new AccountRegistry(modelRuntime, options.agentDir, this.magpie, () =>
			this.broadcast({ type: "providers_changed" }),
		);
		this.accountPool = new AccountPoolPicker({
			pool: (base) => this.accounts.pool(base),
			candidates: (base) =>
				this.modelRuntime
					.getProviders()
					.filter((p) => p.id === base || this.accounts.info(p.id).baseProvider === base)
					.map((p) => p.id),
			configured: (id) => this.modelRuntime.getProviderAuthStatus(id).configured,
			hasModel: (provider, id) => !!this.modelRuntime.getModel(provider, id),
			isPlugin: (id) => this.magpie.isPluginProvider(id),
			usage: (id) => this.magpie.accountUsage(id),
			remaining: (usage, id) => this.magpie.remaining(usage, id),
		});
		this.modelsConfig = new ModelsConfigStore(join(options.agentDir, "models.json"), modelRuntime, () => {
			this.accounts.sync();
			this.notifyProvidersChanged();
		});
		this.auth = new AuthFlows(
			modelRuntime,
			(flow) => {
				this.broadcast({ type: "auth_flow", flow });
				if (flow.status !== "running" && this.magpie.isPluginProvider(flow.providerId))
					void this.magpie.syncAccounts().catch((error) => log.warn(String(error)));
				if (flow.status === "failed" || flow.status === "cancelled") {
					try {
						this.accounts.discardUnsignedAlias(flow.providerId);
					} catch (error) {
						log.warn(`Discarding account ${flow.providerId}: ${String(error)}`);
					}
				}
			},
			() => this.notifyProvidersChanged(),
			(providerId) => this.magpie.isPluginProvider(providerId),
			this.modelsConfig,
			(providerId) => this.magpie.accountFeatures(providerId),
			(providerId) => this.autoCheckin.recordFor(providerId),
			(event) => {
				if (event.type === "logout") this.autoCheckin.clear(event.providerId);
				else this.autoCheckin.triggerSoon(2_000);
			},
			(id) => this.accounts.info(id),
		);
		// Plugin hosts can take a few seconds; sessions do not wait for them.
		void this.magpie.start().catch((error) => log.warn(String(error)));
	}

	/** Coordinate RPC work and session loading with package filesystem mutations. */
	async withPackageResources<T>(action: () => Promise<T>): Promise<T> {
		if (this.packageReservation)
			throw new RequestError("conflict", "Package maintenance is in progress; retry when it finishes");
		this.resourceUsers++;
		try {
			return await action();
		} finally {
			this.resourceUsers--;
		}
	}

	get sandboxSupport(): SandboxSupport {
		return this.options.settings.support;
	}

	readSettings(cwd: string | undefined): MethodResult<"settings.get"> {
		const settings = readPiSettings(this.options.agentDir, cwd);
		return {
			...settings,
			argon: this.options.settings.get(settings.pi.shellPath),
			proxyStatus: getProxyStatus(),
			...(cwd
				? {
						argonProject: this.options.settings.getProject(cwd),
						project: readProjectSettings(cwd, this.isProjectTrusted(cwd)),
					}
				: {}),
		};
	}

	readSettingsText(target: SettingsConfigTarget): MethodResult<"settings.config.getText"> {
		return readSettingsText(this.options.agentDir, target);
	}

	writeSettingsText(
		target: SettingsConfigTarget,
		text: string,
		version: string,
	): MethodResult<"settings.config.setText"> {
		return writeSettingsText(this.options.agentDir, target, text, version);
	}

	readAuthText(): MethodResult<"auth.config.get"> {
		return readAuthText(this.options.agentDir);
	}

	async writeAuthText(text: string, version: string): Promise<MethodResult<"auth.config.set">> {
		const result = writeAuthText(this.options.agentDir, text, version);
		await this.modelRuntime.refresh();
		this.notifyProvidersChanged();
		return result;
	}

	async listExtensions(includeHidden = false): Promise<MethodResult<"extensions.list">> {
		return {
			...(await this.extensionConfig.list(includeHidden)),
			pendingSessions: [...this.sessions.values()].filter((s) => s.configRefreshPending).map((s) => s.sessionId),
		};
	}

	async changeExtension(id: string, action: { enabled: boolean } | { remove: true }): Promise<void> {
		await this.extensionConfig.change(id, action);
		this.broadcast({ type: "extensions_changed" });
		await this.reloadExtensions();
	}

	async reloadExtensions(): Promise<void> {
		await this.extensionConfig.refresh();
		await this.globalExtensions.reload();
		const results = await Promise.allSettled([...this.sessions.values()].map((s) => s.refreshProjectTrust(true)));
		this.broadcast({ type: "extensions_changed" });
		const failure = results.find((r) => r.status === "rejected");
		if (failure?.status === "rejected")
			throw new Error(`Extension settings saved, but a session could not reload: ${String(failure.reason)}`);
	}

	async updateSettings(update: { pi?: Partial<PiSettings>; argon?: Partial<ArgonSettings> }): Promise<void> {
		const folderlessRoot = update.argon?.folderlessRoot;
		if (typeof folderlessRoot === "string" && folderlessRoot.trim()) {
			const problem = await this.folderless.rootProblem(folderlessRoot.trim());
			if (problem) throw new RequestError("bad_request", `The folder for folderless sessions ${problem}`);
		}
		if (update.pi) await writePiSettings(this.options.agentDir, update.pi);
		if (update.argon) await this.options.settings.update(update.argon);
		if (update.argon?.proxy !== undefined) {
			configureHttpDispatcher(this.options.settings.get().proxy);
			sandboxFor(this.options.settings).invalidateProxy();
		}
		if (
			update.argon?.openaiFeatures !== undefined ||
			update.argon?.webSearch !== undefined ||
			update.argon?.imageGen !== undefined ||
			update.argon?.presetsEnabled !== undefined
		)
			for (const session of this.sessions.values()) session.refreshToolSet();
		if (update.argon?.autoCheckin === true) this.autoCheckin.triggerSoon(0);
	}

	notifyProvidersChanged(): void {
		this.refreshProviderFeatures();
		this.broadcast({ type: "providers_changed" });
	}

	refreshProviderFeatures(): void {
		for (const session of this.sessions.values()) session.refreshToolSet();
	}

	async refreshModelCatalog(): Promise<MethodResult<"models.refreshCatalog">> {
		if (this.disposed) throw new RequestError("disconnected", "Backend is shutting down.");
		if (process.env.PI_OFFLINE !== undefined)
			throw new RequestError("bad_request", "Model catalog network access is disabled by PI_OFFLINE.");
		if (this.manualCatalogRefresh) return this.manualCatalogRefresh;
		// A background pass respects freshness; a manual request must still force a fetch after it finishes.
		const background = this.catalogRefresh;
		this.manualCatalogRefresh = (async () => {
			if (background) await background.catch(() => undefined);
			if (this.disposed) throw new RequestError("disconnected", "Backend is shutting down.");
			return this.fetchModelCatalog(true);
		})().finally(() => {
			this.manualCatalogRefresh = undefined;
		});
		return this.manualCatalogRefresh;
	}

	private fetchModelCatalog(force: boolean): Promise<MethodResult<"models.refreshCatalog">> {
		const controller = new AbortController();
		this.catalogRefreshController = controller;
		let timedOut = false;
		const timeout = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, MODEL_CATALOG_REFRESH_TIMEOUT_MS);
		timeout.unref();
		this.catalogRefresh = (async () => {
			try {
				const result = await this.modelRuntime.refresh({
					allowNetwork: true,
					...(force ? { force: true } : {}),
					signal: controller.signal,
				});
				if (this.disposed && !timedOut) throw new RequestError("disconnected", "Backend is shutting down.");
				if (timedOut || result.aborted || controller.signal.aborted)
					throw new RequestError("timeout", "Model catalog refresh timed out.");
				const failed: MethodResult<"models.refreshCatalog">["failed"] = [];
				const reloginRequired: string[] = [];
				for (const [providerId, error] of result.errors) {
					if (error instanceof ModelsError && error.code === "oauth") reloginRequired.push(providerId);
					else failed.push({ providerId, error: error.message });
				}
				// Every session uses this same runtime; refresh() has already reloaded its model snapshot.
				if (!this.disposed) this.notifyProvidersChanged();
				return { failed, reloginRequired };
			} catch (error) {
				if (timedOut) throw new RequestError("timeout", "Model catalog refresh timed out.");
				if (this.disposed && controller.signal.aborted)
					throw new RequestError("disconnected", "Backend is shutting down.");
				if (controller.signal.aborted) throw new RequestError("timeout", "Model catalog refresh timed out.");
				throw error;
			} finally {
				clearTimeout(timeout);
				if (this.catalogRefreshController === controller) this.catalogRefreshController = undefined;
			}
		})().finally(() => {
			this.catalogRefresh = undefined;
		});
		return this.catalogRefresh;
	}

	private startModelCatalogRefresh(): void {
		if (!(this.options.backgroundModelCatalogRefresh ?? process.env.VITEST !== "true")) return;
		const refresh = () => {
			if (this.disposed || process.env.PI_OFFLINE !== undefined || this.catalogRefresh || this.manualCatalogRefresh)
				return;
			void this.fetchModelCatalog(false)
				.then(({ failed, reloginRequired }) => {
					if (failed.length) log.warn("Background model catalog refresh failed for providers", { failed });
					if (reloginRequired.length) log.debug("Model catalogs need provider sign-in", { reloginRequired });
				})
				.catch((error) => {
					if (!this.disposed) log.warn("Background model catalog refresh", error);
				});
		};
		refresh();
		this.catalogRefreshTimer = setInterval(refresh, MODEL_CATALOG_REFRESH_INTERVAL_MS);
		this.catalogRefreshTimer.unref();
	}

	getPresets(sessionId?: string): MethodResult<"presets.get"> {
		const session =
			(sessionId ? this.sessions.get(sessionId) : undefined) ??
			[...this.sessions.values()].find((s) => !s.snapshot().state.subagent);
		const rawModes = session ? session.getRegisteredModes() : [...BUILTIN_MODES];
		const readOptional = (file: string): string | undefined => {
			try {
				if (!existsSync(file)) return undefined;
				const text = readFileSync(file, "utf8").trim();
				return text || undefined;
			} catch {
				return undefined;
			}
		};
		// SYSTEM.md is what an unset preamble uses, so it is the slot's default. APPEND_SYSTEM.md is not shown: pi adds
		// it whatever the append slot holds, so editing or clearing it there would not do what the editor shows.
		const systemMd = readOptional(join(this.options.agentDir, "SYSTEM.md"));
		const modes = systemMd
			? rawModes.map((mode) => ({
					...mode,
					promptSlots: mode.promptSlots.map((slot) =>
						slot.id === "preamble" ? { ...slot, defaultText: systemMd } : slot,
					),
				}))
			: rawModes;
		const fallbackShell =
			!session && process.platform === "win32" ? this.readSettings(undefined).argon.windowsShellResolved : undefined;
		const tools = session
			? session.getAvailableTools()
			: FALLBACK_TOOLS.map((tool) => ({
					...tool,
					name: tool.name === "bash" && fallbackShell ? fallbackShell : tool.name,
					feature: toolFeature(tool.name),
				}));
		return {
			config: this.agentConfig.getInfo(modes),
			presets: structuredClone([...BUILTIN_PRESETS]),
			features: session ? session.getModelFeatures() : [...MODEL_FEATURES],
			modes,
			tools,
			enabled: this.options.settings.get().presetsEnabled !== false,
		};
	}

	async saveAgentConfig(config: AgentConfig): Promise<MethodResult<"presets.save">> {
		const session = [...this.sessions.values()].find((s) => !s.snapshot().state.subagent);
		const modes = session ? session.getRegisteredModes() : [...BUILTIN_MODES];
		const saved = await this.agentConfig.save(config, modes);
		for (const open of this.sessions.values()) open.reloadAgentConfig();
		return { config: saved };
	}

	async applyPreset(params: MethodParams<"presets.apply">): Promise<MethodResult<"presets.apply">> {
		const session = [...this.sessions.values()].find((s) => !s.snapshot().state.subagent);
		const modes = session ? session.getRegisteredModes() : [...BUILTIN_MODES];
		const config = await this.agentConfig.applyPreset(params, modes);
		for (const open of this.sessions.values()) open.reloadAgentConfig();
		return { config };
	}

	async updateArgonProject({ cwd, set, unset }: MethodParams<"settings.updateArgonProject">) {
		const before = this.options.settings.getProject(cwd).mcpServers;
		await this.options.settings.updateProject(cwd, set, unset);
		if (JSON.stringify(before) !== JSON.stringify(this.options.settings.getProject(cwd).mcpServers))
			this.broadcast({ type: "mcp_config_changed" });
	}
	updateProjectSettings(cwd: string, set?: Partial<ProjectPiSettings>, unset?: (keyof ProjectPiSettings)[]): void {
		writeProjectSettings(cwd, set, unset);
	}

	/** Whether pi would load `cwd`'s project settings now (saved or session decision, else the default). */
	private isProjectTrusted(cwd: string): boolean {
		const defaultTrust = SettingsManager.create(cwd, this.options.agentDir, { projectTrusted: false });
		return this.resolveTrust(cwd, defaultTrust.getDefaultProjectTrust()).trusted;
	}

	private resolveTrust(cwd: string, defaultTrust: DefaultProjectTrust) {
		// A folderless session's directory is made by the backend: nothing in it the user has to trust (D53).
		if (this.folderless.has(cwd)) return { trusted: true, info: { status: "not_required" as const } };
		return resolveProjectTrust(cwd, this.projectTrustStore, this.sessionTrustDecisions, defaultTrust);
	}

	/** `sessionDir` settings of known projects (pi lists only its default session directory). */
	private async projectSessionDirs(sessionCwds: string[]): Promise<string[]> {
		const cwds = new Set([...(await this.listProjects()).map((p) => p.cwd), ...sessionCwds]);
		const dirs = new Set<string>();
		for (const cwd of cwds) {
			if (!existsSync(cwd)) continue;
			const projectTrusted = this.isProjectTrusted(cwd);
			let settings: SettingsManager;
			try {
				settings = SettingsManager.create(cwd, this.options.agentDir, { projectTrusted });
			} catch {
				// Unreadable settings: nothing extra to scan for this project.
				continue;
			}
			const dir = settings.getSessionDir();
			if (dir) dirs.add(resolve(cwd, dir));
		}
		const defaultDir = resolve(sessionsDir());
		return [...dirs].filter((dir) => !isInside(defaultDir, dir));
	}

	/** Restart magpie after plugin changes; providers appear/disappear for all sessions. */
	async changePlugin(action: "install" | "remove", spec: string): Promise<string> {
		return this.magpie.change(action, spec);
	}

	static async create(options: RegistryOptions): Promise<SessionRegistry> {
		SessionRegistry.cleanupLegacyTraces(options.argonHome);
		const modelRuntime = await ModelRuntime.create({
			authPath: join(options.agentDir, "auth.json"),
			modelsPath: join(options.agentDir, "models.json"),
		});
		const registry = new SessionRegistry(options, modelRuntime);
		await registry.folderless.load().catch((error) => log.warn("Folderless manifest", error));
		registry.folderlessSweep = registry.sweepFolderless();
		await registry.agentConfig.load(options.settings.legacyDefaultToolPreset());
		await registry.onboarding.load(async () => {
			if (registry.agentConfig.hasStoredConfig()) return true;
			if (await hasProviderCredentials(options.agentDir)) return true;
			const roots = new Set([
				join(options.agentDir, "sessions"),
				sessionsDir(),
				...(await registry.projectSessionDirs([])),
			]);
			for (const root of roots) if ((await listSessionFiles(root)).length) return true;
			for (const path of registry.prefs.externalSessions()) if (existsSync(path)) return true;
			return false;
		});
		await registry.migrateLegacyWebSearch().catch((error) => log.warn("Web search settings migration", error));
		await registry.migrateLegacyOpenaiSettings().catch((error) => log.warn("OpenAI settings migration", error));
		registry.startModelCatalogRefresh();
		return registry;
	}

	private static cleanupLegacyTraces(argonHome: string): void {
		// Request traces were removed in 0.1.40; delete their leftover sidecar files. Remove this after a few releases.
		void rm(join(argonHome, "traces"), { recursive: true, force: true }).catch((error) =>
			log.warn("Legacy trace cleanup", error),
		);
	}

	private async migrateLegacyWebSearch(): Promise<void> {
		if (!this.agentConfig.hasStoredConfig()) return;
		const config = this.agentConfig.get();
		const features = { ...config.features };
		const legacy = features["codex-web-run"];
		if (legacy === undefined) return;
		if (features["web-search"] === undefined) features["web-search"] = legacy;
		const webSearch = this.options.settings.get().webSearch;
		if (legacy && (!webSearch?.mode || webSearch.mode === "current"))
			await this.options.settings.update({ webSearch: { ...webSearch, mode: "codex" } });
		delete features["codex-web-run"];
		await this.agentConfig.save({ ...config, features });
		log.info("Migrated codex-web-run to web-search settings");
	}

	/**
	 * `gptApplyPatch: false` and `openaiFeatures: "off"` duplicate the extension switches (decisions D20).
	 * The GUI no longer writes them; old clients still may, so they keep working until the next start,
	 * when they become disabled extensions.
	 */
	private async migrateLegacyOpenaiSettings(): Promise<void> {
		const { gptApplyPatch, openaiFeatures } = this.options.settings.get();
		const disable = [
			...(gptApplyPatch ? [] : ["builtin:apply-patch"]),
			...(openaiFeatures === "off" ? ["builtin:codex-compact", "builtin:codex-web-run", "builtin:codex-imagegen"] : []),
		];
		if (!disable.length) return;
		for (const id of disable) await this.extensionConfig.change(id, { enabled: false });
		await this.options.settings.update({
			gptApplyPatch: true,
			...(openaiFeatures === "off" ? { openaiFeatures: "openai" as const } : {}),
		});
		log.info(`Moved legacy OpenAI settings to extension switches: ${disable.join(", ")}`);
	}

	onGlobalEvent(listener: (event: GlobalEvent) => void): () => void {
		this.globalListeners.add(listener);
		return () => this.globalListeners.delete(listener);
	}

	get(sessionId: string): ManagedSession | undefined {
		return this.sessions.get(sessionId);
	}

	require(sessionId: string): ManagedSession {
		const session = this.sessions.get(sessionId);
		if (!session) throw new NotFoundError(`Session not loaded: ${sessionId}`);
		return session;
	}

	async create(
		cwd: string,
		options: Omit<Extract<SessionTarget, { kind: "new" }>, "kind" | "cwd"> = {},
	): Promise<ManagedSession> {
		return this.load({ kind: "new", cwd, ...options });
	}

	async open(sessionPath: string): Promise<ManagedSession> {
		if (this.disposed) throw new NotFoundError("Session registry is shutting down");
		for (const session of this.sessions.values()) {
			if (session.sessionPath === sessionPath) return session;
		}
		// The old session_unloaded broadcast must precede attaching to a new runtime with the same id.
		for (const [session, disposal] of this.unloading) {
			if (session.sessionPath !== sessionPath) continue;
			await disposal;
			return this.open(sessionPath);
		}
		// pi would silently start a new session at a missing path (with the backend's cwd).
		if (!existsSync(sessionPath)) throw new NotFoundError(`Session file not found: ${sessionPath}`);
		let loading = this.opening.get(sessionPath);
		if (!loading) {
			const readOnly = isSubagentSessionPath(sessionPath, this.options.agentDir);
			loading = this.load({ kind: "open", sessionPath, ...(readOnly ? { readOnly: true } : {}) }).finally(() =>
				this.opening.delete(sessionPath),
			);
			this.opening.set(sessionPath, loading);
		}
		const session = await loading;
		// An extension can request shutdown even during registration.
		if (this.sessions.get(session.sessionId) !== session) throw new NotFoundError(`Session not loaded: ${sessionPath}`);
		return session;
	}

	private async requireKnownSession(sessionPath: string) {
		const known =
			[...this.sessions.values()].some((s) => s.sessionPath === sessionPath) ||
			(await this.sessionIndex.list()).some((info) => info.path === sessionPath);
		if (!known) throw new NotFoundError(`Not a known session: ${sessionPath}`);
	}
	async setPinned(sessionPath: string, pinned: boolean) {
		await this.requireKnownSession(sessionPath);
		await this.prefs.setPinned(sessionPath, pinned);
		this.broadcast({ type: "sessions_changed" });
	}
	async setArchived(sessionPath: string, archived: boolean) {
		await this.requireKnownSession(sessionPath);
		if (archived) {
			const running = [...this.sessions.values()].some((s) => s.sessionPath === sessionPath && s.isListedRunning);
			if (running) throw new RequestError("conflict", "Cannot archive a running session");
		}
		await this.prefs.setArchived(sessionPath, archived);
		this.broadcast({ type: "sessions_changed" });
	}

	async unload(sessionId: string, force = false): Promise<void> {
		const session = this.sessions.get(sessionId);
		if (!session) return;
		this.cancelIdleUnload(session);
		if (!force && session.hasActiveSubagents) return;
		this.releasableSubagents.delete(sessionId);
		this.sessions.delete(sessionId);
		const disposal = session.dispose();
		this.unloading.set(session, disposal);
		try {
			await disposal;
		} finally {
			this.unloading.delete(session);
			this.uploadsGc.sessionUnloaded();
		}
		this.broadcast({ type: "session_unloaded", sessionId });
		// A blank folderless session never got a file: its directory goes with it while still empty (D53).
		const { cwd, folderless } = session.snapshot().state;
		if (folderless && !session.isReadOnly && !(session.sessionPath && existsSync(session.sessionPath)))
			await this.releaseFolderless(cwd, { onlyIfEmpty: true });
	}

	/** Delete a session file. Only files pi lists as sessions are accepted, so clients cannot delete anything else. */
	async delete(sessionPath: string): Promise<void> {
		// A new session has no file until its first reply: deleting it only unloads it.
		const unsaved = [...this.sessions.values()].find((s) => s.sessionPath === sessionPath && !existsSync(sessionPath));
		if (unsaved) {
			const { cwd, folderless } = unsaved.snapshot().state;
			await this.unload(unsaved.sessionId, true);
			if (folderless) await this.releaseFolderless(cwd);
			this.broadcast({ type: "sessions_changed" });
			return;
		}
		const info = (await this.sessionIndex.list()).find((item) => item.path === sessionPath);
		if (!info) throw new NotFoundError(`Not a known session: ${sessionPath}`);
		for (const session of [...this.sessions.values()]) {
			if (session.sessionPath === sessionPath) {
				if (session.isRunning) await session.abort();
				await this.unload(session.sessionId, true);
			}
		}
		const uploadKeys = await this.uploadsGc.readDeletedSession(sessionPath);
		await unlink(sessionPath);
		this.sessionIndex.invalidate(sessionPath);
		await this.prefs.forget(sessionPath);
		void this.uploadsGc.cleanDeletedSession(uploadKeys);
		await this.releaseFolderless(info.cwd);
		this.broadcast({ type: "sessions_changed" });
	}

	// -------------------------------------------------------------------------
	// Folderless sessions (decisions D53, docs/folderless.md)

	/** Sessions other than `except` whose cwd is `dir`: listed ones (not subagents') and loaded ones without a file. */
	private async folderlessUsers(dir: string, except?: string): Promise<number> {
		const key = canonicalProjectPath(dir);
		const paths = new Set<string>();
		for (const info of await this.sessionIndex.list({ forCleanup: true })) {
			if (info.path === except || isSubagentSessionPath(info.path, this.options.agentDir)) continue;
			if (canonicalProjectPath(info.cwd) === key) paths.add(info.path);
		}
		let unsaved = 0;
		for (const session of this.sessions.values()) {
			if (session.isReadOnly || (session.sessionPath && paths.has(session.sessionPath))) continue;
			if (session.sessionPath === except) continue;
			if (canonicalProjectPath(session.snapshot().state.cwd) === key) unsaved++;
		}
		return paths.size + unsaved;
	}

	/** Delete a folderless directory no session uses any more. Never throws: the session is gone already. */
	private async releaseFolderless(cwd: string, options: { onlyIfEmpty?: boolean } = {}): Promise<void> {
		try {
			if (!this.folderless.has(cwd)) return;
			if ((await this.folderlessUsers(cwd)) > 0) return;
			await this.folderless.remove(cwd, options);
		} catch (error) {
			log.warn(`Deleting folderless directory ${cwd}`, error);
		}
	}

	/** What deleting a folderless session would remove. */
	async folderlessInfo(sessionPath: string) {
		const loaded = [...this.sessions.values()].find((s) => s.sessionPath === sessionPath);
		const cwd =
			loaded?.snapshot().state.cwd ?? (await this.sessionIndex.list()).find((info) => info.path === sessionPath)?.cwd;
		if (!cwd) throw new NotFoundError(`Not a known session: ${sessionPath}`);
		if (!this.folderless.has(cwd)) throw new RequestError("bad_request", "Not a folderless session");
		const [info, sharedWith] = await Promise.all([this.folderless.info(cwd), this.folderlessUsers(cwd, sessionPath)]);
		return { ...info, sharedWith };
	}

	/** Make a folderless session's directory and start a session in it. */
	async createFolderless(): Promise<ManagedSession> {
		const dir = await this.folderless.create();
		try {
			return await this.create(dir);
		} catch (error) {
			await this.folderless.remove(dir, { onlyIfEmpty: true }).catch(() => undefined);
			throw error;
		}
	}

	/** Startup: delete registered directories no session uses (skipped when the listing fails). */
	private async sweepFolderless(): Promise<void> {
		try {
			const cwds = (await this.sessionIndex.list({ forCleanup: true })).map((info) => info.cwd);
			if (this.disposed) return;
			await this.folderless.sweep(cwds);
		} catch (error) {
			log.warn("Folderless sweep", error);
		}
	}

	/** New session with the history before a user message; returns its path and the message text. */
	async fork(sessionId: string, itemId: string): Promise<{ sessionPath: string; text: string }> {
		const source = this.require(sessionId);
		const { leafId, text } = source.forkPoint(itemId);
		const path = source.branchToNewFile(leafId);
		const target = path ? await this.open(path) : await this.emptyCopyOf(source);
		return { sessionPath: target.sessionPath ?? "", text };
	}

	/** New session with a copy of the current branch (or a specified leaf). */
	async clone(sessionId: string, leafId?: string): Promise<{ sessionPath: string }> {
		const source = this.require(sessionId);
		const path = source.branchToNewFile(leafId ?? source.leafId);
		const target = path ? await this.open(path) : await this.emptyCopyOf(source);
		return { sessionPath: target.sessionPath ?? "" };
	}

	/** A fork/clone with no history: a new session in the same project, keeping the source's model. */
	private async emptyCopyOf(source: ManagedSession): Promise<ManagedSession> {
		const { cwd, model } = source.snapshot().state;
		const target = await this.create(cwd, { parentSession: source.sessionPath });
		if (model) await target.setModel(model, this.modelRuntime).catch(() => undefined);
		return target;
	}

	// -------------------------------------------------------------------------
	// Project preferences ($ARGON_HOME/projects.json, per backend environment)
	// -------------------------------------------------------------------------

	private get projectsPath(): string {
		return join(this.options.argonHome, "projects.json");
	}

	async listProjects(): Promise<ProjectPrefs[]> {
		try {
			const data = JSON.parse(await readFile(this.projectsPath, "utf8")) as { projects?: ProjectPrefs[] };
			if (!Array.isArray(data.projects)) return [];
			const legacy = canonicalProjectPath(this.folderless.legacyDir);
			return data.projects.filter((project) => canonicalProjectPath(project.cwd) !== legacy);
		} catch {
			return [];
		}
	}

	async updateProject(update: ProjectPrefs): Promise<void> {
		const all = await this.listProjects();
		const projects = all.filter((p) => p.cwd !== update.cwd);
		const previous = all.find((p) => p.cwd === update.cwd);
		const next: ProjectPrefs = { ...previous, ...update };
		if (next.name !== undefined) {
			const trimmed = next.name.trim();
			if (trimmed) next.name = trimmed;
			else delete next.name;
		}
		if (next.pinned || next.hidden || next.addedAt || next.name) projects.push(next);
		await writeFile(this.projectsPath, `${JSON.stringify({ projects }, null, 2)}\n`, { mode: 0o600 });
		this.broadcast({ type: "projects_changed" });
	}

	async setProjectTrust({ cwd, decision }: MethodParams<"projects.setTrust">): Promise<void> {
		const path = canonicalProjectPath(cwd);
		let affectedPath = path;
		switch (decision) {
			case "trust_session":
			case "deny_session":
				this.sessionTrustDecisions.set(path, decision === "trust_session");
				break;
			case "trust_parent": {
				const parent = projectTrustParent(path);
				if (parent === undefined) throw new Error("The project folder has no parent");
				this.projectTrustStore.setMany([
					{ path: parent, decision: true },
					{ path, decision: null },
				]);
				this.sessionTrustDecisions.delete(path);
				affectedPath = parent;
				break;
			}
			case "trust":
			case "deny":
				this.projectTrustStore.set(path, decision === "trust");
				this.sessionTrustDecisions.delete(path);
				break;
		}
		this.trustRevision++;

		const updates = [...this.sessions.values()]
			.filter((session) => {
				const child = relative(affectedPath, canonicalProjectPath(session.snapshot().state.cwd));
				return child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
			})
			.map((session) => session.refreshProjectTrust());
		const results = await Promise.allSettled(updates);
		this.broadcast({ type: "projects_changed" });
		for (const result of results) {
			if (result.status === "rejected") throw result.reason;
		}
	}

	async list(cwd?: string, includeEmptyId?: string): Promise<SessionSummary[]> {
		const all = await this.sessionIndex.list();
		const infos = cwd ? all.filter((info) => info.cwd === cwd) : all;
		const byId = new Map<string, SessionSummary>();
		for (const info of infos) {
			const loaded = this.sessions.get(info.id);
			byId.set(info.id, {
				sessionId: info.id,
				sessionPath: info.path,
				cwd: info.cwd,
				name: loaded ? (loaded.snapshot().state.name ?? info.name) : info.name,
				// For loaded sessions, the current branch's first message (it changes when an edit branches).
				firstMessage: (loaded && firstUserText(loaded)) || info.firstMessage,
				messageCount: info.messageCount,
				createdAt: info.created.getTime(),
				modifiedAt: info.modified.getTime(),
				...withLastPrompt(info.lastPromptAt),
				loaded: Boolean(loaded),
				running: loaded?.isListedRunning ?? false,
				...(loaded?.lastRunOutcome ? { lastRunOutcome: loaded.lastRunOutcome } : {}),
				...(loaded?.awaitingInput ? { awaitingInput: true } : {}),
				pinnedAt: this.prefs.pinnedAt(info.path),
				...(this.prefs.isArchived(info.path) ? { archived: true } : {}),
				...(this.folderless.has(info.cwd) ? { folderless: true as const } : {}),
			});
		}
		// New sessions have no file until their first reply; show them once something happened in them
		// (a blank, idle session is not a conversation yet and stays out of the list).
		for (const session of this.sessions.values()) {
			if (session.isReadOnly) continue;
			if (byId.has(session.sessionId)) continue;
			const state = session.snapshot().state;
			if (cwd && state.cwd !== cwd) continue;
			if (state.items.length === 0 && !session.isListedRunning && session.sessionId !== includeEmptyId) continue;
			byId.set(session.sessionId, {
				sessionId: session.sessionId,
				sessionPath: session.sessionPath ?? "",
				cwd: state.cwd,
				name: state.name,
				firstMessage: firstUserText(session) ?? "",
				messageCount: 0,
				createdAt: session.createdAt,
				modifiedAt: session.createdAt,
				// No file until the first reply: the session was just started by a prompt.
				lastPromptAt: session.createdAt,
				loaded: true,
				running: session.isListedRunning,
				...(session.lastRunOutcome ? { lastRunOutcome: session.lastRunOutcome } : {}),
				...(session.awaitingInput ? { awaitingInput: true } : {}),
				pinnedAt: session.sessionPath ? this.prefs.pinnedAt(session.sessionPath) : undefined,
				...(session.sessionPath && this.prefs.isArchived(session.sessionPath) ? { archived: true } : {}),
				...(state.folderless ? { folderless: true as const } : {}),
			});
		}
		// Only the user's own sends move a session (not the agent's replies); ties by id keep the order stable.
		const recency = (summary: SessionSummary) => summary.lastPromptAt ?? summary.modifiedAt;
		return [...byId.values()].sort(
			(a, b) => recency(b) - recency(a) || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0),
		);
	}

	async listSubagents(cwd?: string): Promise<SubagentInfo[]> {
		const targetCwd = cwd || process.cwd();
		const projectTrusted = Boolean(cwd && existsSync(cwd) && this.isProjectTrusted(cwd));
		const agents = await discoverAgents(targetCwd, {
			agentDir: this.options.agentDir,
			projectTrusted,
			customize: effectiveSubagentSettings(this.options.settings.get().subagents ?? {}).customize,
		});
		return agents.map(toSubagentInfo);
	}

	async subagentListing(cwd?: string) {
		return {
			agents: await this.listSubagents(cwd),
			customize: this.options.settings.get().subagents?.customize === true,
			agentsDir: join(this.options.agentDir, "agents"),
		};
	}

	async setSubagentCustomize(enabled: boolean, cwd?: string) {
		if (typeof enabled !== "boolean") throw new RequestError("bad_request", "enabled must be a boolean");
		if (enabled) await exportBuiltinAgents(this.options.agentDir);
		await this.options.settings.update({ subagents: { ...this.options.settings.get().subagents, customize: enabled } });
		return this.subagentListing(cwd);
	}

	private requireSubagentCustomize() {
		if (!this.options.settings.get().subagents?.customize)
			throw new RequestError("bad_request", "Custom subagents are disabled");
	}

	async saveSubagent(
		preset: SubagentPresetInput,
		cwd?: string,
	): Promise<{ agent: SubagentInfo; agents: SubagentInfo[] }> {
		this.requireSubagentCustomize();
		const saved = await saveUserAgent(this.options.agentDir, preset);
		const originalName = preset.originalName?.trim();
		if (originalName && originalName !== saved.name) {
			await this.migrateSubagentSettingsKey(originalName, saved.name);
		}
		return {
			agent: toSubagentInfo(saved),
			agents: await this.listSubagents(cwd),
		};
	}

	async deleteSubagent(name: string, cwd?: string): Promise<{ agents: SubagentInfo[] }> {
		this.requireSubagentCustomize();
		const deleted = await deleteUserAgent(this.options.agentDir, name);
		if (!deleted) {
			throw new RequestError("not_found", `No user subagent preset found for "${name}"`);
		}
		if (!isBuiltinAgentName(name)) {
			await this.migrateSubagentSettingsKey(name, undefined);
		}
		return { agents: await this.listSubagents(cwd) };
	}

	private async migrateSubagentSettingsKey(fromName: string, toName: string | undefined): Promise<void> {
		const current = this.options.settings.get().subagents ?? {};
		const fromKey = fromName.toLowerCase();
		let changed = false;

		const nextModels = { ...(current.models ?? {}) };
		for (const key of Object.keys(nextModels)) {
			if (key.toLowerCase() === fromKey) {
				const value = nextModels[key];
				delete nextModels[key];
				if (toName && value) nextModels[toName] = value;
				changed = true;
			}
		}

		const nextThinking = { ...(current.thinking ?? {}) };
		for (const key of Object.keys(nextThinking)) {
			if (key.toLowerCase() === fromKey) {
				const value = nextThinking[key];
				delete nextThinking[key];
				if (toName && value) nextThinking[toName] = value;
				changed = true;
			}
		}

		let nextDisabled = current.disabled ? [...current.disabled] : undefined;
		if (nextDisabled?.some((entry) => entry.toLowerCase() === fromKey)) {
			nextDisabled = nextDisabled.filter((entry) => entry.toLowerCase() !== fromKey);
			if (toName) nextDisabled.push(toName);
			changed = true;
		}

		if (changed) {
			await this.options.settings.update({
				subagents: {
					...current,
					models: nextModels,
					thinking: nextThinking,
					disabled: nextDisabled ?? [],
				},
			});
		}
	}

	async listModels(cwd?: string): Promise<MethodResult<"models.list">> {
		const available = await this.modelRuntime.getAvailable();
		const models: ModelInfo[] = available.map((model) => ({
			provider: model.provider,
			id: model.id,
			name: model.name ?? model.id,
			reasoning: Boolean(model.reasoning),
			thinkingLevels: getSupportedThinkingLevels(model),
			contextWindow: model.contextWindow,
			webSearch: supportsNativeWebSearch(model),
		}));
		if (!cwd) return { models };
		const settings = SettingsManager.create(cwd, this.options.agentDir, {
			projectTrusted: existsSync(cwd) && this.isProjectTrusted(cwd),
		});
		const patterns = settings.getEnabledModels();
		if (!patterns?.length) return { models };
		const { scopedModels, diagnostics } = await resolveModelScopeWithDiagnostics(patterns, this.modelRuntime);
		const usable = new Set(models.map((m) => `${m.provider}/${m.id}`));
		const seen = new Set<string>();
		const scoped: NonNullable<MethodResult<"models.list">["scoped"]> = [];
		for (const { model, thinkingLevel } of scopedModels) {
			const key = `${model.provider}/${model.id}`;
			if (!usable.has(key) || seen.has(key)) continue;
			seen.add(key);
			scoped.push({ provider: model.provider, id: model.id, ...(thinkingLevel ? { thinkingLevel } : {}) });
		}
		return { models, scoped, scopeWarnings: diagnostics.map((d) => d.message) };
	}

	/** A user's pick: it becomes the default model, which blank sessions follow (decisions D49). */
	async setModel(sessionId: string, model: ModelRef): Promise<void> {
		const session = this.require(sessionId);
		await this.applyModel(session, model);
		this.accounts.setPoolDefault(model.pool ? { provider: model.provider, id: model.id } : undefined);
		await writePiSettings(this.options.agentDir, { defaultModel: { provider: model.provider, id: model.id } }).catch(
			(error) => log.warn("could not save default model", error),
		);
		for (const blank of this.blankSessions(session))
			await this.applyModel(blank, model).catch((error) => log.warn("could not update a blank session", error));
	}

	/** A user's pick: remembered for the session's model, and applied to blank sessions on that model. */
	async setThinkingLevel(sessionId: string, level: ThinkingLevel): Promise<void> {
		const session = this.require(sessionId);
		session.setThinkingLevel(level);
		const { model, modelPool } = session.snapshot().state;
		if (!model) return;
		const provider = baseProviderOf(modelPool ?? model.provider);
		await this.modelPrefs.setThinkingLevel({ provider, id: model.id }, level);
		for (const blank of this.blankSessions(session)) {
			const state = blank.snapshot().state;
			if (state.model?.id === model.id && baseProviderOf(state.modelPool ?? state.model.provider) === provider)
				blank.setThinkingLevel(level);
		}
	}

	/** Switch a session to `model` (picking an account for a pool) with the level remembered for it. */
	private async applyModel(session: ManagedSession, model: ModelRef): Promise<void> {
		const resolved = model.pool
			? this.accountPool.pick(model.provider, model.id)
			: { model: { provider: model.provider, id: model.id }, pool: undefined };
		await session.setModel(resolved.model, this.modelRuntime, resolved.pool);
		const level = this.modelPrefs.thinkingLevel(model);
		if (level) session.setThinkingLevel(level);
	}

	/**
	 * Loaded sessions with nothing sent yet, other than `except`. "New session" reuses these, so they follow
	 * the defaults; subagents and read-only transcripts keep theirs.
	 */
	private blankSessions(except: ManagedSession): ManagedSession[] {
		return [...this.sessions.values()].filter(
			(s) =>
				s !== except && !s.isReadOnly && !s.isRunning && !s.snapshot().state.parentSessionId && !s.hasUserMessage(),
		);
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		for (const timer of this.idleUnloadTimers.values()) clearTimeout(timer);
		this.idleUnloadTimers.clear();
		clearInterval(this.catalogRefreshTimer);
		this.catalogRefreshController?.abort();
		await this.folderlessSweep?.catch(() => undefined);
		await this.searchTools.dispose().catch(() => undefined);
		await this.packages.dispose();
		await this.globalExtensions.dispose();
		this.gitWatcher.dispose();
		await this.uploadsGc.dispose();
		await this.prefs.flush();
		await this.modelPrefs.flush();
		const sessions = [...this.sessions.values()];
		await Promise.allSettled(sessions.filter((s) => s.isReadOnly && s.isRunning).map((s) => s.abort()));
		this.sessions.clear();
		this.releasableSubagents.clear();
		await Promise.allSettled([...this.unloading.values(), ...sessions.map((s) => s.dispose())]);
		this.auth.dispose();
		this.autoCheckin.dispose();
		await this.magpie.dispose().catch(() => undefined);
		await this.modelRuntime.settleCredentialWrites().catch(() => undefined);
	}

	private load(target: SessionTarget): Promise<ManagedSession> {
		return this.withPackageResources(() => this.loadWithResources(target));
	}

	private async loadWithResources(target: SessionTarget): Promise<ManagedSession> {
		let revision = this.trustRevision;
		let extensionRevision = this.extensionConfig.revision;
		const session = await ManagedSession.load(target, {
			onNotification: (notice, owner) => this.notify({ ...notice, scope: "session", ...notificationTarget(owner) }),
			packageBunHost: this.magpie,
			agentDir: this.options.agentDir,
			modelRuntime: this.modelRuntime,
			nativeAccountBase: (id) => this.accounts.nativeAccountBase(id),
			settings: this.options.settings,
			agentConfigStore: this.agentConfig,
			extensionConfig: this.extensionConfig,
			sessionHost: this.sessionHost,
			isFolderless: (cwd) => this.folderless.has(cwd),
			resolveProjectTrust: (cwd, defaultTrust, extensions, onError) =>
				this.folderless.has(cwd)
					? Promise.resolve({ trusted: true, info: { status: "not_required" } })
					: resolveProjectTrustWithExtensions(
							cwd,
							this.projectTrustStore,
							this.sessionTrustDecisions,
							defaultTrust,
							extensions
								? {
										...extensions,
										extensions: extensions.extensions.filter((extension) =>
											this.extensionConfig.allowsLoaded(extension.path),
										),
									}
								: undefined,
							onError,
						),
		});
		try {
			const defaultPool = this.accounts.poolDefault;
			const current = session.snapshot().state.model;
			if (
				target.kind === "new" &&
				defaultPool &&
				current &&
				baseProviderOf(current.provider) === defaultPool.provider &&
				current.id === defaultPool.id &&
				this.accounts.pool(defaultPool.provider)?.enabled
			) {
				const resolved = this.accountPool.pick(defaultPool.provider, defaultPool.id);
				await session.setModel(resolved.model, this.modelRuntime, resolved.pool);
			}
			if (target.kind === "new" && !target.parentSession && !session.isReadOnly) {
				const { model, modelPool } = session.snapshot().state;
				const level = model && this.modelPrefs.thinkingLevel({ provider: modelPool ?? model.provider, id: model.id });
				if (level) session.setThinkingLevel(level);
			}
			// A trust request can land while this session is loading and still absent from the registry.
			while (revision !== this.trustRevision || extensionRevision !== this.extensionConfig.revision) {
				const reload = extensionRevision !== this.extensionConfig.revision;
				revision = this.trustRevision;
				extensionRevision = this.extensionConfig.revision;
				await session.refreshProjectTrust(reload);
			}
		} catch (error) {
			await session.dispose();
			throw error;
		}
		this.register(session);
		return session;
	}

	private readonly sessionHost: ExtensionSessionHost = {
		createSession: (cwd, options) => this.create(cwd, options),
		openSession: (sessionPath) => this.open(sessionPath),
		announce: (from, to) => {
			if (to.sessionPath) {
				this.broadcast({ type: "session_requested", fromSessionId: from.sessionId, sessionPath: to.sessionPath });
			}
		},
		// An extension's ctx.shutdown(): the CLI exits; Argon only unloads that session (others keep running).
		shutdown: (session) => {
			if (this.sessions.get(session.sessionId) !== session) return false;
			log.info(`session ${session.sessionId} requested shutdown`);
			void this.unload(session.sessionId, true).catch((error) => log.error("shutdown unload failed", error));
			return true;
		},
		spawnSubagent: async (config: SubagentRuntimeOptions) => {
			if (config.resumeSessionPath) {
				const existing = [...this.sessions.values()].find((s) => s.sessionPath === config.resumeSessionPath);
				if (existing) {
					if (existing.isRunning) {
						throw new RequestError("conflict", "Cannot resume a subagent session that is currently running");
					}
					await this.unload(existing.sessionId);
				}
			}
			const child = await this.loadWithResources({ kind: "subagent", config });
			child.onClientDetached(() => {
				if (this.releasableSubagents.has(child.sessionId) && !child.hasClients) {
					void this.unload(child.sessionId).catch((error) => log.warn("subagent unload failed", error));
				}
			});
			return child.asSubagentHandle();
		},
		releaseSubagent: (sessionId: string) => {
			const child = this.sessions.get(sessionId);
			if (!child) return;
			this.releasableSubagents.add(sessionId);
			if (!child.hasClients) {
				void this.unload(sessionId).catch((error) => log.warn("subagent unload failed", error));
			}
		},
	};

	private cancelIdleUnload(session: ManagedSession): void {
		const timer = this.idleUnloadTimers.get(session);
		if (!timer) return;
		clearTimeout(timer);
		this.idleUnloadTimers.delete(session);
	}

	private updateIdleUnload(session: ManagedSession): void {
		if (this.idleUnloadMs <= 0 || this.disposed || this.sessions.get(session.sessionId) !== session) return;
		if (!session.canIdleUnload) this.cancelIdleUnload(session);
		else if (!this.idleUnloadTimers.has(session)) this.armIdleUnload(session);
	}

	private armIdleUnload(session: ManagedSession, remaining = this.idleUnloadMs): void {
		const id = session.sessionId;
		// Node turns delays above its signed 32-bit limit into 1 ms.
		const delay = Math.min(remaining, MAX_TIMEOUT_MS);
		const timer = setTimeout(() => {
			this.idleUnloadTimers.delete(session);
			if (this.disposed || this.sessions.get(id) !== session) return;
			if (remaining > delay) {
				this.armIdleUnload(session, remaining - delay);
			} else if (this.packageReservation || this.resourceUsers > 0 || this.unloading.size) {
				this.armIdleUnload(session);
			} else if (session.canIdleUnload) {
				void this.unload(id)
					.then(() => log.info(`session ${id} unloaded after ${this.idleUnloadMs} ms idle`))
					.catch((error) => log.warn(`idle unload failed for session ${id}`, error));
			}
		}, delay);
		this.idleUnloadTimers.set(session, timer.unref());
	}

	private register(session: ManagedSession): void {
		this.sessions.set(session.sessionId, session);
		if (session.isReadOnly) {
			log.info(`subagent session loaded ${session.sessionId} (${session.snapshot().state.cwd})`);
			return;
		}
		const path = session.sessionPath;
		if (path && !isInside(resolve(sessionsDir()), resolve(path))) void this.prefs.addExternalSession(resolve(path));
		if (this.idleUnloadMs > 0) session.onIdleStateChanged(() => this.updateIdleUnload(session));
		const notifications = new SessionNotifications(session, (notice) => this.notify(notice));
		session.onIdleStateChanged(() => notifications.checkIdle());
		// Run state and pending interactions affect the session list (status dots, names, message counts).
		let listedRunning = session.isListedRunning;
		session.subscribe((envelope) => {
			const type = envelope.event.type;
			if (type === "run_settled") {
				const state = session.snapshot().state;
				if (state.model) this.accountPool.stale(state.model.provider);
				void this.gitWatcher.turnEnded(state.cwd);
			}
			const nextRunning = session.isListedRunning;
			notifications.onEvent(envelope.event, listedRunning, nextRunning);
			if (
				type === "run_started" ||
				type === "run_settled" ||
				type === "name_changed" ||
				type === "interaction_requested" ||
				type === "interaction_resolved" ||
				nextRunning !== listedRunning
			) {
				this.broadcast({ type: "sessions_changed" });
			}
			listedRunning = nextRunning;
			this.updateIdleUnload(session);
		});
		log.info(`session loaded ${session.sessionId} (${session.snapshot().state.cwd})`);
		this.broadcast({ type: "sessions_changed" });
		session.resumeAfterRegister();
		this.updateIdleUnload(session);
	}

	private notify(notice: Notice): void {
		if (!this.disposed) this.broadcast({ type: "system_notification", eventId: randomUUID(), notice });
	}

	broadcast(event: GlobalEvent): void {
		for (const listener of this.globalListeners) listener(event);
	}
}

function firstUserText(session: ManagedSession): string | undefined {
	const first = session.snapshot().state.items.find((item) => item.kind === "user");
	return first?.kind === "user" ? capFirstMessage(first.text) : undefined;
}

export class NotFoundError extends Error {
	override name = "NotFoundError";
}

function withLastPrompt(at: number | undefined): { lastPromptAt?: number } {
	return at === undefined ? {} : { lastPromptAt: at };
}
