/**
 * Backend-wide extension host (decisions D28): loads global extensions once per backend so their
 * settings sections, UI handlers, and providers are available even when no session is open.
 */

import type { ExtensionClientInfo, GlobalEvent, Methods } from "@argon/shared";
import {
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	type ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import {
	createExtensionUiBridge,
	type ExtensionNotificationRequest,
	type ExtensionUiBridge,
} from "./extension-ui-bridge.ts";
import { createLogger } from "./log.ts";

const log = createLogger("global-extensions");

type ClientModule = Methods["extensions.clientModule"]["result"];
type ClientKind = NonNullable<Methods["extensions.clientModule"]["params"]["kind"]>;

export interface GlobalExtensionHostOptions {
	onNotification?: (notice: ExtensionNotificationRequest) => void;
	agentDir: string;
	modelRuntime: ModelRuntime;
	broadcast: (event: GlobalEvent) => void;
}

export class GlobalExtensionHost {
	private runtime: AgentSessionRuntime | undefined;
	private bridge: ExtensionUiBridge | undefined;
	private readonly clients = new Map<string, ExtensionClientInfo>();
	private readonly states = new Map<string, unknown>();
	private startPromise: Promise<void> | undefined;
	private disposed = false;

	constructor(private readonly options: GlobalExtensionHostOptions) {}

	start(): Promise<void> {
		if (this.disposed) return Promise.resolve();
		if (!this.startPromise) {
			this.startPromise = this.load().catch((error) => {
				log.warn("Global extension host failed to start", error);
			});
		}
		return this.startPromise;
	}

	async reload(): Promise<void> {
		if (this.disposed) return;
		await this.teardown();
		this.startPromise = this.load().catch((error) => {
			log.warn("Global extension host failed to reload", error);
		});
		await this.startPromise;
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		await this.teardown();
	}

	snapshot(): { clients: Record<string, ExtensionClientInfo>; states: Record<string, unknown> } {
		return {
			clients: Object.fromEntries(this.clients),
			states: Object.fromEntries(this.states),
		};
	}

	clientModule(namespace: string, kind: ClientKind = "script"): ClientModule {
		if (!this.bridge) throw new Error(`No global extension UI client for namespace "${namespace}"`);
		return this.bridge.clientModule(namespace, kind);
	}

	async call(namespace: string, method: string, params: unknown): Promise<unknown> {
		if (!this.bridge) throw new Error(`No global extension UI handler for namespace: ${namespace}`);
		return this.bridge.call(namespace, method, params);
	}

	private async teardown(): Promise<void> {
		const runtime = this.runtime;
		const bridge = this.bridge;
		this.runtime = undefined;
		this.bridge = undefined;
		if (bridge) bridge.clear();
		for (const namespace of [...this.clients.keys()]) {
			this.clients.delete(namespace);
			this.options.broadcast({ type: "global_extension_client_changed", namespace });
		}
		for (const namespace of [...this.states.keys()]) {
			this.states.delete(namespace);
			this.options.broadcast({ type: "global_extension_state_changed", namespace });
		}
		if (runtime) {
			try {
				await runtime.dispose();
			} catch (error) {
				log.warn("Global extension host dispose failed", error);
			}
		}
	}

	private async load(): Promise<void> {
		const bridge = createExtensionUiBridge({ scope: "global", onNotification: this.options.onNotification });
		bridge.onEvent((event) => {
			if (event.type === "extension_client_changed") {
				if (event.client) this.clients.set(event.namespace, event.client);
				else this.clients.delete(event.namespace);
				this.options.broadcast({
					type: "global_extension_client_changed",
					namespace: event.namespace,
					client: event.client,
				});
			} else if (event.type === "extension_state_changed") {
				if (event.state === undefined) this.states.delete(event.namespace);
				else this.states.set(event.namespace, event.state);
				this.options.broadcast({
					type: "global_extension_state_changed",
					namespace: event.namespace,
					state: event.state,
				});
			} else if (event.type === "extension_event") {
				this.options.broadcast({
					type: "global_extension_event",
					namespace: event.namespace,
					name: event.name,
					data: event.data,
				});
			}
		});

		const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, agentDir, sessionManager }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir,
				modelRuntime: this.options.modelRuntime,
				resourceLoaderOptions: {
					extensionFactories: [bridge.extension],
					noPromptTemplates: true,
					noSkills: true,
					noThemes: true,
				},
			});
			const result = await createAgentSessionFromServices({
				services,
				sessionManager,
				model: undefined,
				thinkingLevel: "off",
			});
			return { ...result, services, diagnostics: services.diagnostics };
		};

		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: this.options.agentDir,
			agentDir: this.options.agentDir,
			sessionManager: SessionManager.inMemory(),
		});
		if (this.disposed) {
			await runtime.dispose();
			return;
		}
		await runtime.session.bindExtensions({
			uiContext: undefined,
			commandContextActions: undefined,
			shutdownHandler: undefined,
			onError: (err) => log.warn(`Global extension error (${err.extensionPath})`, err.error),
		});
		this.bridge = bridge;
		this.runtime = runtime;
	}
}
