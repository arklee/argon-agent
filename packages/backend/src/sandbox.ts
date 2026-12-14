import { randomUUID } from "node:crypto";
import type { PermissionMode } from "@argon/shared";
import {
	type BashOperations,
	createBashToolDefinition,
	createPowerShellToolDefinition,
	getPowerShellConfig,
	getShellConfig,
	type InlineExtension,
	type ShellConfig,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { InteractionBroker } from "./interactions.ts";
import { log } from "./log.ts";
import { isValidAllowedDomainEntry, matchesDomainPatternWithPort } from "./sandbox-domain.ts";
import { classifySandboxOutcome, type SandboxMode, spawnSandboxedArgv, type WrappedCommand } from "./sandbox-driver.ts";
import { wrapBwrap } from "./sandbox-linux.ts";
import { wrapSeatbelt } from "./sandbox-macos.ts";
import { SandboxPolicy } from "./sandbox-policy.ts";
import { SandboxProxy } from "./sandbox-proxy.ts";
import { WINDOWS_DENIAL_SIGNATURES, WINDOWS_RUNNER_FAILURE_RULES, WindowsAclHost } from "./sandbox-windows.ts";
import type { ArgonSettingsStore } from "./settings.ts";
import { type ModelShell, powerShellCommand, shellSpawnSpec } from "./shell-spawn.ts";

export interface SandboxSession {
	id: string;
	cwd: string;
	broker: InteractionBroker;
	allowedDomains: Set<string>;
	extraWritableRoots?: string[];
}

interface Invocation {
	ptyInput?: import("./sandbox-driver.ts").SpawnSandboxedOptions["ptyInput"];
	codex?: boolean;
	session: SandboxSession;
	toolCallId: string;
	signal?: AbortSignal;
}

/**
 * Tracks active sandboxed commands and maps proxy requests back to the originating session.
 * Per-invocation proxy tokens provide exact attribution; unauthenticated requests fall back
 * deterministically to the active-session heuristic.
 */
export class NetworkAttribution {
	private readonly active = new Map<string, Invocation>();
	private readonly tokens = new Map<string, Invocation>();
	private latest: Invocation | undefined;

	constructor(private readonly onForget?: (sessionId: string) => void) {}

	start(call: Invocation): { token: string; finish: () => void } {
		const key = randomUUID();
		const token = randomUUID();
		this.active.set(key, call);
		this.tokens.set(token, call);
		this.latest = call;
		return {
			token,
			finish: () => {
				this.active.delete(key);
				this.tokens.delete(token);
			},
		};
	}

	select(token?: string): { call: Invocation | undefined; ambiguous: boolean } {
		if (token) {
			const exact = this.tokens.get(token);
			if (exact) return { call: exact, ambiguous: false };
		}
		const calls = [...this.active.values()];
		const sessions = new Set(calls.map((call) => call.session.id));
		return { call: calls.at(-1) ?? this.latest, ambiguous: sessions.size !== 1 };
	}

	hasActive(): boolean {
		return this.active.size > 0;
	}

	forget(sessionId: string): void {
		for (const [key, call] of this.active) {
			if (call.session.id === sessionId) this.active.delete(key);
		}
		for (const [token, call] of this.tokens) {
			if (call.session.id === sessionId) this.tokens.delete(token);
		}
		if (this.latest?.session.id === sessionId) {
			this.latest = [...this.active.values()].at(-1);
		}
		this.onForget?.(sessionId);
	}
}

export class ArgonSandbox {
	private readonly windowsHost = new WindowsAclHost();
	readonly attribution = new NetworkAttribution((sessionId) => this.windowsHost.forget(sessionId));
	private proxy: SandboxProxy | undefined;
	private initialization: Promise<void> | undefined;
	private proxyDirty = false;

	constructor(private readonly settings: ArgonSettingsStore) {}

	async initialize(): Promise<void> {
		if (!this.settings.support.supported) throw new Error(this.settings.support.reason);
		this.initialization ??= this.initializeOnce().catch((error) => {
			this.settings.support.reason = `Sandbox initialization failed: ${error instanceof Error ? error.message : error}`;
			log.error(this.settings.support.reason);
			throw new Error(this.settings.support.reason);
		});
		return this.initialization;
	}

	private async initializeOnce(): Promise<void> {
		if (this.settings.support.networkIsolation) {
			const proxy = new SandboxProxy((request) => this.askNetwork(request.host, request.port, request.token));
			await proxy.start(this.settings.support.mechanism === "bwrap");
			this.proxy = proxy;
		}
	}

	async askNetwork(host: string, port?: number, token?: string): Promise<boolean> {
		const { call, ambiguous } = this.attribution.select(token);
		if (ambiguous) {
			log.warn(
				`Sandbox network request for ${host}: ambiguous session attribution; using most recently started command`,
			);
		}
		if (!call) return false;
		// Resolve grants at request time. Project grants require unambiguous session attribution.
		if (
			this.settings
				.allowedDomainsFor(ambiguous ? undefined : call.session.cwd)
				.some((pattern) => domainMatches(host, pattern, port)) ||
			call.session.allowedDomains.has(host)
		) {
			return true;
		}
		const response = await call.session.broker.request(
			{ kind: "network_access", host, port, toolCallId: call.toolCallId },
			{ signal: call.signal, timeoutMs: 600_000, fallback: { decision: "deny" } },
		);
		const decision = "decision" in response ? response.decision : "deny";
		if (decision === "allow_session") call.session.allowedDomains.add(host);
		if (decision === "allow_always") {
			try {
				await this.settings.addAllowedDomain(host);
			} catch (error) {
				log.warn(`Could not save sandbox domain: ${error}`);
				return false;
			}
		}
		return decision === "allow" || decision === "allow_session" || decision === "allow_always";
	}

	operations(call: Invocation, config?: ShellConfig, mode: SandboxMode = "workspace-write"): BashOperations {
		return {
			exec: async (command, cwd, options) => {
				if (this.proxyDirty && !this.attribution.hasActive()) await this.dispose();
				await this.initialize();
				if (options.signal?.aborted) throw new Error("aborted");

				const { argv: commandArgv, env: extraEnv } = shellSpawnSpec(config ?? getShellConfig(), command);
				// A command's workdir must not grant a new writable root.
				const policy = new SandboxPolicy(
					call.session.cwd,
					this.settings.argonHome,
					undefined,
					undefined,
					call.session.extraWritableRoots,
				);
				const { token, finish } = this.attribution.start({ ...call, signal: options.signal });

				try {
					const env = { ...(options.env ?? process.env), ...extraEnv };
					delete env.BASH_ENV;
					delete env.ENV;

					const mechanism = this.settings.support.mechanism;
					if (mechanism === "windows-acl") {
						if (call.ptyInput) throw new Error("PTY is unavailable in the Windows sandbox. Retry with tty: false.");
						const result = await this.windowsHost.exec(commandArgv, cwd, call.session.id, mode, {
							codex: call.codex,
							workspace: call.session.cwd,
							onData: options.onData,
							signal: options.signal,
							timeout: options.timeout,
							extraEnv,
							env,
						});
						const outcome = classifySandboxOutcome(
							result.exitCode,
							result.outputTail,
							WINDOWS_DENIAL_SIGNATURES,
							WINDOWS_RUNNER_FAILURE_RULES,
						);
						if (outcome.runnerFailure) {
							throw new Error(`Sandbox runner failed: ${outcome.runnerFailure}`);
						}
						if (outcome.denied) {
							options.onData(Buffer.from(denialHint(mode, call.codex)));
						}
						return { exitCode: result.exitCode };
					}

					const proxyPort = mode === "full-write-keep-read-deny" ? undefined : this.proxy?.port;
					if (proxyPort) {
						const proxyUrl = `http://argon:${token}@127.0.0.1:${proxyPort}`;
						env.HTTP_PROXY = proxyUrl;
						env.HTTPS_PROXY = proxyUrl;
						env.http_proxy = proxyUrl;
						env.https_proxy = proxyUrl;
					}

					let wrapped: WrappedCommand;
					if (mechanism === "bwrap") {
						const dir = this.proxy?.socketDir;
						if (mode !== "full-write-keep-read-deny" && (!dir || !proxyPort))
							throw new Error("Sandbox runner failed: missing bwrap proxy socket");
						const stripElectron = Boolean(
							proxyPort && process.versions.electron && env.ELECTRON_RUN_AS_NODE === undefined,
						);
						if (proxyPort && process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
						wrapped = wrapBwrap(commandArgv, policy, {
							mode,
							proxy: dir && proxyPort ? { dir, port: proxyPort, stripElectron } : undefined,
						});
					} else {
						wrapped = wrapSeatbelt(commandArgv, policy, { mode, proxyPort });
					}

					const result = await spawnSandboxedArgv(wrapped.argv, cwd, {
						cleanupGroup: call.codex,
						ptyInput: call.ptyInput,
						onData: options.onData,
						signal: options.signal,
						timeout: options.timeout,
						env,
					});

					const outcome = classifySandboxOutcome(
						result.exitCode,
						result.outputTail,
						wrapped.denialSignatures,
						wrapped.runnerFailureRules,
					);
					if (outcome.runnerFailure) {
						throw new Error(`Sandbox runner failed: ${outcome.runnerFailure}`);
					}
					if (outcome.denied) {
						options.onData(Buffer.from(denialHint(mode, call.codex)));
					}
					return { exitCode: result.exitCode };
				} finally {
					finish();
				}
			},
		};
	}

	invalidateProxy(): void {
		if (!this.initialization) return;
		this.proxyDirty = true;
		if (!this.attribution.hasActive()) void this.dispose().catch(() => {});
	}

	async dispose(): Promise<void> {
		this.initialization = undefined;
		this.proxyDirty = false;
		this.windowsHost.dispose();
		if (this.proxy) {
			const proxy = this.proxy;
			this.proxy = undefined;
			await proxy.close();
		}
	}
}

/** Keep settings matching identical to the proxy, including port-scoped domains. */
export function domainMatches(host: string, pattern: string, port = 443): boolean {
	return isValidAllowedDomainEntry(pattern) && matchesDomainPatternWithPort(host, port, pattern);
}

export function validateAllowedDomains(domains: unknown): domains is string[] {
	return (
		Array.isArray(domains) && domains.every((domain) => typeof domain === "string" && isValidAllowedDomainEntry(domain))
	);
}

const sandboxes = new WeakMap<ArgonSettingsStore, ArgonSandbox>();
export function sandboxFor(settings: ArgonSettingsStore): ArgonSandbox {
	let sandbox = sandboxes.get(settings);
	if (!sandbox) {
		sandbox = new ArgonSandbox(settings);
		sandboxes.set(settings, sandbox);
	}
	return sandbox;
}

function denialHint(mode: SandboxMode, codex = false): string {
	if (codex) return `\n[Sandboxed command failed under ${mode} mode. Check the sandbox policy before retrying.]\n`;
	const nextMode = mode === "read-only" ? "workspace-write" : "full-access";
	return `\n[Sandboxed command failed under ${mode} mode. If this was caused by sandbox restrictions and wider access is necessary, retry with sandboxPermissions: "${nextMode}" and a brief justification to request approval.]\n`;
}

export interface ShellHost {
	usesCodexTools?(): boolean;
	inPlanMode?(): boolean;
	mode(): PermissionMode;
	promptMode?(): PermissionMode;
	session(): SandboxSession;
	settings: ArgonSettingsStore;
	cwd: string;
	modelShell?: ModelShell;
	resetShell?(): void;
	commandPrefix?: string;
}

export function createSandboxExtension(host: ShellHost): InlineExtension {
	return {
		name: "argon-sandbox",
		hidden: true,
		factory(pi) {
			const selected = host.modelShell;
			const bashOptions = {
				shellPath: selected?.shellPath,
				commandPrefix: host.commandPrefix,
			};
			const base = createBashToolDefinition(host.cwd, bashOptions);
			const parameters = Type.Object({
				...base.parameters.properties,
				sandboxPermissions: Type.Optional(
					Type.Union([Type.Literal("workspace-write"), Type.Literal("full-access")], {
						description:
							"Request wider sandbox permissions only after a command was blocked by the current sandbox mode; requires user approval.",
					}),
				),
				justification: Type.Optional(
					Type.String({
						description: "Brief reason explaining why wider sandbox permissions are needed.",
					}),
				),
			});
			// A section, not a returned `systemPrompt`: returning one forces the whole prompt, which drops the sections
			// pi updates during a run (codemode, mcp_servers) and rewrites the cached prompt whenever any section changes.
			pi.on("before_agent_start", (event) => {
				const mode = host.promptMode?.() ?? host.mode();
				const { sections } = event.systemPromptOptions;
				if (mode === "full-access") {
					delete sections.sandbox;
					return undefined;
				}
				const note = host.usesCodexTools?.()
					? `Sandbox mode: ${mode}. ${mode === "read-only" ? "Writes are blocked." : "Writes are limited to approved roots."} Only after a sandbox denial, request approval via sandbox_permissions: 'require_escalated' with justification if necessary. Never request escalation in Plan Mode.`
					: mode === "read-only"
						? "Sandbox mode: read-only (writes are blocked; if a command truly needs wider access after failing, retry with sandboxPermissions: 'workspace-write' or 'full-access' and justification)."
						: "Sandbox mode: workspace-write (writes are limited to the workspace and temp directories; if a command truly needs access outside the sandbox after failing, retry with sandboxPermissions: 'full-access' and justification).";
				// A prompt another extension forced ignores sections, so append to it instead.
				const forced = event.systemPromptOptions.forceSystemPrompt;
				if (forced !== undefined) return { systemPrompt: forced ? `${forced}\n\n${note}` : note };
				sections.sandbox = note;
				return undefined;
			});
			// Both tools must enforce the sandbox even if a preset or extension activates the other one.
			const definitions = [base];
			if (process.platform === "win32" || selected?.kind === "powershell")
				definitions.push(createPowerShellToolDefinition(host.cwd));
			for (const toolBase of definitions) {
				const powershell = toolBase.name === "powershell";
				pi.registerTool({
					...toolBase,
					...(powershell ? { defaultActive: false } : {}),
					parameters,
					async execute(id, input, signal, onUpdate, ctx) {
						const sessionMode = host.mode();
						const support = host.settings.support;
						if (sessionMode === "full-access" || !support.supported) {
							return toolBase.execute(id, input, signal, onUpdate, ctx);
						}
						const rawInput = input as {
							sandboxPermissions?: "workspace-write" | "full-access";
							dangerouslyDisableSandbox?: boolean;
						};
						const escalated =
							rawInput.sandboxPermissions ?? (rawInput.dangerouslyDisableSandbox === true ? "full-access" : undefined);

						let execMode: SandboxMode;
						if (escalated === "full-access") {
							if (support.mechanism === "windows-acl") {
								return toolBase.execute(id, input, signal, onUpdate, ctx);
							}
							execMode = "full-write-keep-read-deny";
						} else if (escalated === "workspace-write") {
							execMode = "workspace-write";
						} else {
							execMode = sessionMode;
						}

						const config =
							selected && selected.kind === toolBase.name
								? selected.config()
								: powershell
									? getPowerShellConfig()
									: getShellConfig();
						const operations = sandboxFor(host.settings).operations(
							{ session: host.session(), toolCallId: id, signal },
							config,
							execMode,
						);
						const tool = powershell
							? createPowerShellToolDefinition(host.cwd, {
									operations: {
										exec: (command, cwd, options) => operations.exec(powerShellCommand(config, command), cwd, options),
									},
								})
							: createBashToolDefinition(host.cwd, { ...bashOptions, operations });
						return tool.execute(id, input, signal, onUpdate, ctx);
					},
				});
			}
		},
	};
}
