/** Global package operations use pi's installer, without a CLI or terminal UI. */
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { GlobalPackageInfo, MethodParams, PackageOperation, PackagesStatus } from "@argon/shared";
import { DefaultPackageManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import {
	applyPackageManager,
	commandAvailable,
	type PackageBunHost,
	selectPackageManager,
} from "./package-manager-command.ts";
import { packageKind } from "./package-source.ts";
import { RequestError } from "./request-error.ts";

export { packageKind } from "./package-source.ts";

const defaults = {
	createManager(agentDir: string) {
		// Never inherit a project's package declarations or npmCommand.
		const settingsManager = SettingsManager.create(agentDir, agentDir, { projectTrusted: false });
		const errors = settingsManager.drainErrors();
		if (errors.length)
			throw new Error(`Cannot read package settings: ${errors.map((e) => String(e.error)).join("; ")}`);
		return {
			settingsManager,
			manager: new DefaultPackageManager({ cwd: agentDir, agentDir, settingsManager, commandOutput: "capture" }),
		};
	},
	commandAvailable,
	bunForPackages: async () => undefined as Awaited<ReturnType<PackageBunHost["bunForPackages"]>>,
	ensureManagedBun: async (_onProgress: (progress: { received: number; total?: number }) => void): Promise<string> => {
		throw new Error("Managed Bun host is unavailable");
	},
};

export class PackageManagement {
	private readonly deps: typeof defaults;
	private readonly operations = new Map<string, PackageOperation>();
	private latest?: PackageOperation;
	private running?: Promise<void>;
	private closed = false;
	constructor(
		private readonly agentDir: string,
		private readonly callbacks: {
			/** Synchronous exclusive reservation, before any async work. */
			reserve(): () => void;
			reload(): Promise<void>;
			changed(): void;
		},
		deps: Partial<typeof defaults> = {},
	) {
		this.deps = { ...defaults, ...deps };
	}

	get busy(): boolean {
		return this.latest?.state === "running";
	}

	async status(): Promise<PackagesStatus> {
		const { manager, settingsManager } = this.deps.createManager(this.agentDir);
		const packageManager = await selectPackageManager(this.agentDir, this.deps);
		applyPackageManager(settingsManager, packageManager);
		const resolved = await manager.resolve(async () => "skip");
		return {
			items: manager
				.listConfiguredPackages()
				.filter((p) => p.scope === "user")
				.map((p) => {
					const installed = !!p.installedPath && existsSync(p.installedPath);
					const count = (kind: keyof NonNullable<GlobalPackageInfo["contents"]>) =>
						resolved[kind].filter(
							(r) => r.metadata.scope === "user" && r.metadata.origin === "package" && r.metadata.source === p.source,
						).length;
					return {
						source: p.source,
						kind: packageKind(p.source),
						path: p.installedPath,
						installed,
						contents: installed
							? {
									extensions: count("extensions"),
									skills: count("skills"),
									prompts: count("prompts"),
									themes: count("themes"),
								}
							: undefined,
					};
				}),
			packageManager,
			tools: ["git"].map((name) => ({ name, available: this.deps.commandAvailable(name) })),
			operation: this.latest ? structuredClone(this.latest) : undefined,
		};
	}

	start(params: MethodParams<"packages.change">): PackageOperation {
		if (this.closed) throw new RequestError("conflict", "Backend is shutting down");
		if (
			typeof params.requestId !== "string" ||
			!params.requestId ||
			params.requestId.length > 128 ||
			!["install", "update", "uninstall"].includes(params.action) ||
			typeof params.source !== "string" ||
			!params.source.trim() ||
			params.source.length > 4096 ||
			[...params.source].some((c) => c.charCodeAt(0) < 32)
		)
			throw new RequestError("bad_request", "Invalid package operation");
		let source = params.action === "install" ? params.source.trim() : params.source;
		if (params.action === "install" && source.startsWith("~/")) source = join(homedir(), source.slice(2));
		const previous = this.operations.get(params.requestId);
		if (previous) {
			if (previous.source !== source || previous.action !== params.action)
				throw new RequestError("conflict", "Package request ID was already used for another operation");
			return structuredClone(previous);
		}
		if (this.busy) throw new RequestError("conflict", "Another package operation is in progress");
		if (params.action === "install" && packageKind(source) === "local" && !isAbsolute(source))
			throw new RequestError(
				"bad_request",
				"Use an absolute path on the backend, or an npm: / git: / HTTPS / SSH source",
			);
		const release = this.callbacks.reserve();
		const operation: PackageOperation = {
			id: params.requestId,
			action: params.action,
			source,
			state: "running",
			phase: "package",
			messages: [],
		};
		this.latest = operation;
		this.operations.set(operation.id, operation);
		if (this.operations.size > 50) this.operations.delete(this.operations.keys().next().value as string);
		this.running = Promise.resolve().then(async () => {
			try {
				mkdirSync(this.agentDir, { recursive: true });
				const { manager, settingsManager } = this.deps.createManager(this.agentDir);
				if (
					params.action !== "install" &&
					!manager.listConfiguredPackages().some((p) => p.scope === "user" && p.source === source)
				)
					throw new Error("Unknown global package; refresh the list before updating or uninstalling");
				const kind = packageKind(source);
				if (params.action === "update" && kind === "local")
					throw new Error("Local packages are updated in their source directory");
				const needsManager = kind === "npm" || (kind === "git" && params.action !== "uninstall");
				if (kind === "git" && params.action !== "uninstall" && !this.deps.commandAvailable("git"))
					throw new Error(
						"Required command not found on the backend: git. Install it in this environment and restart the backend if PATH changed.",
					);
				let choice = await selectPackageManager(this.agentDir, this.deps);
				if (needsManager && choice.kind === "bun-download") {
					operation.phase = "prepare";
					this.callbacks.changed();
					let last = -Infinity;
					const command = await this.deps.ensureManagedBun((progress) => {
						operation.download = { ...progress };
						const now = performance.now();
						if (now - last >= 250) {
							last = now;
							this.callbacks.changed();
						}
					});
					choice = { kind: "bun-managed", command };
					operation.phase = "package";
					this.callbacks.changed();
				}
				applyPackageManager(settingsManager, choice);
				manager.setProgressCallback((event) => {
					operation.messages.push((event.message || `${event.action}: ${event.type}`).slice(0, 2000));
					operation.messages = operation.messages.slice(-30);
					this.callbacks.changed();
				});
				if (params.action === "install") await manager.installAndPersist(source, { local: false });
				else if (params.action === "update") await manager.update(source);
				else if (!(await manager.removeAndPersist(source, { local: false })))
					throw new Error("Package is no longer configured");
				await settingsManager.flush();
				const writeErrors = settingsManager.drainErrors();
				if (writeErrors.length)
					throw new Error(
						`Package files changed, but saving settings failed: ${writeErrors.map((e) => String(e.error)).join("; ")}`,
					);
				operation.phase = "reload";
				this.callbacks.changed();
				try {
					await this.callbacks.reload();
				} catch (error) {
					operation.reloadError = String(error).slice(0, 4000);
				}
				operation.state = "succeeded";
			} catch (error) {
				operation.state = "failed";
				operation.error = String(error).slice(0, 4000);
			} finally {
				operation.phase = "done";
				release();
				this.callbacks.changed();
			}
		});
		this.callbacks.changed();
		return structuredClone(operation);
	}

	async dispose(): Promise<void> {
		this.closed = true;
		await this.running;
	}
}
