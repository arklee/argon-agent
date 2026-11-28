import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import type {
	DesktopConnection,
	DesktopConnectionKind,
	DesktopIdentityChange,
	DesktopLinkState,
	ServerFrame,
	SshTarget,
	WslTarget,
} from "@argon/shared";
import { type RemoteTarget, TargetError } from "../../backend/src/remote/gateway.ts";
import { createSsh, sameTarget, targetDetail } from "./ssh.ts";
import { createWsl, validWslTarget } from "./wsl.ts";

/** Targets are constructed only from main's startup configuration, never renderer input. */
export function connectionCatalog(packaged: boolean, bridgePath: string, env: NodeJS.ProcessEnv = process.env) {
	const connections: DesktopConnection[] = [{ id: "local", kind: "local", label: hostname() }];
	const socket = env.ARGON_DEV_REMOTE_SOCKET;
	const token = env.ARGON_DEV_REMOTE_TOKEN;
	if (!packaged && socket && token) {
		connections.push({ id: "dev-remote", kind: "dev-socket", label: "Dev remote", detail: socket });
	}
	const resolvers: Record<DesktopConnectionKind, () => RemoteTarget | undefined> = {
		local: () => undefined,
		ssh: () => undefined,
		wsl: () => undefined,
		"dev-socket": () => ({
			spawn: {
				command: process.execPath,
				args: [bridgePath, "--socket", socket!],
				env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
			},
			token: async () => token!,
		}),
	};
	return {
		connections,
		async resolveTarget(id: string): Promise<RemoteTarget | undefined> {
			const connection = connections.find((entry) => entry.id === id);
			return connection ? resolvers[connection.kind]() : undefined;
		},
	};
}

export interface ConnectionFile {
	activeId: string;
	connections: DesktopConnection[];
	identities: Record<string, { target?: SshTarget; environmentId?: string }>;
}
function validTarget(value: unknown): value is SshTarget {
	if (!value || typeof value !== "object") return false;
	const target = value as SshTarget;
	return (
		typeof target.hostname === "string" &&
		typeof target.user === "string" &&
		Number.isInteger(target.port) &&
		target.port > 0 &&
		target.port <= 65535
	);
}
export async function readConnections(path: string): Promise<ConnectionFile> {
	const result: ConnectionFile = { activeId: "local", connections: [], identities: {} };
	try {
		const saved = JSON.parse(await readFile(path, "utf8"));
		if (!saved || typeof saved !== "object") return result;
		if (typeof saved.activeId === "string") result.activeId = saved.activeId;
		if (Array.isArray(saved.connections))
			for (const entry of saved.connections) {
				if (
					entry?.kind === "wsl" &&
					typeof entry.id === "string" &&
					entry.id.startsWith("wsl:") &&
					validWslTarget(entry.wsl)
				) {
					if (
						result.connections.some(
							(c) => c.id === entry.id || (c.wsl?.distro === entry.wsl.distro && c.wsl?.user === entry.wsl.user),
						)
					)
						continue;
					result.connections.push({
						id: entry.id,
						kind: "wsl",
						wsl: entry.wsl,
						label: entry.wsl.distro,
						detail: `${entry.wsl.user} · WSL 2`,
					});
					const environmentId = saved.identities?.[entry.id]?.environmentId;
					result.identities[entry.id] = typeof environmentId === "string" ? { environmentId } : {};
					continue;
				}
				if (
					entry?.kind !== "ssh" ||
					typeof entry.id !== "string" ||
					!entry.id.startsWith("ssh:") ||
					typeof entry.alias !== "string" ||
					!entry.alias ||
					entry.alias.startsWith("-") ||
					!validTarget(entry.target)
				)
					continue;
				if (result.connections.some((c) => c.id === entry.id || c.alias === entry.alias)) continue;
				const identity = saved.identities?.[entry.id];
				const target = validTarget(identity?.target) ? identity.target : entry.target;
				result.connections.push({
					id: entry.id,
					kind: "ssh",
					alias: entry.alias,
					label: entry.alias,
					target,
					detail: targetDetail(target),
				});
				result.identities[entry.id] = {
					target,
					...(typeof identity?.environmentId === "string" ? { environmentId: identity.environmentId } : {}),
				};
			}
	} catch (error) {
		if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return result;
}
export async function writeConnections(path: string, value: ConnectionFile): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
		await rename(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

/** All mutations, including identity learning, share one queue to avoid lost atomic writes. */
export async function createConnections(
	path: string,
	packaged: boolean,
	bridgePath: string,
	env: NodeJS.ProcessEnv,
	emit: (state: DesktopLinkState) => void,
	platform = process.platform,
) {
	const catalog = connectionCatalog(packaged, bridgePath, env);
	let saved = await readConnections(path);
	catalog.connections.push(
		...saved.connections.filter((c) => (platform === "win32" ? c.kind === "wsl" : c.kind === "ssh")),
	);
	if (!catalog.connections.some((c) => c.id === saved.activeId)) saved.activeId = "local";
	const ssh = createSsh(packaged, env);
	const wsl = createWsl(env);
	const pending = new Map<string, DesktopIdentityChange>();
	const suspended = new Set<string>();
	const starts = new Map<string, Promise<Awaited<ReturnType<typeof ssh.start>>>>();
	const versions = new Map<string, string>();
	const metadata = new Map<string, { persistent: boolean; warning?: string }>();
	const failures = new Map<string, DesktopLinkState & { state: "lost" }>();
	let queue = Promise.resolve();
	function mutate<T>(operation: () => Promise<T>): Promise<T> {
		const next = queue.then(operation);
		queue = next.then(
			() => {},
			() => {},
		);
		return next;
	}
	async function persist(next: ConnectionFile) {
		await writeConnections(path, next);
		saved = next;
	}
	function identityError(id: string, actual: DesktopIdentityChange["actual"]): TargetError {
		const expected = saved.identities[id];
		pending.set(id, { connectionId: id, expected: { ...expected }, actual });
		return new TargetError("Remote environment identity changed", "identity_changed", true);
	}
	function recordFailure(id: string, error: unknown): TargetError {
		const failure = error instanceof TargetError ? error : new TargetError("Remote connection failed", "other", false);
		const state: DesktopLinkState & { state: "lost" } = {
			connectionId: id,
			state: "lost",
			reason: failure.message,
			failure: failure.failure as import("@argon/shared").DesktopLinkFailure,
		};
		failures.set(id, state);
		emit(state);
		return failure;
	}
	return {
		remoteVersion: (id: string) => versions.get(id),
		suspend: async (id: string, value: boolean) => {
			if (value) {
				suspended.add(id);
				// A reconnect already executing start must finish before stop can be sent.
				await starts.get(id)?.catch(() => {});
			} else suspended.delete(id);
		},
		async runtimeTarget(id: string) {
			const connection = catalog.connections.find((c) => c.id === id);
			if (id === saved.activeId && connection?.kind === "wsl" && connection.wsl) {
				if (pending.has(id)) throw new Error("Remote environment identity changed");
				await wsl.validate(connection.wsl);
				return connection.wsl;
			}
			if (id !== saved.activeId || connection?.kind !== "ssh" || !connection.alias)
				throw new Error("No active SSH connection");
			if (pending.has(id)) throw new Error("Remote environment identity changed");
			const target = await ssh.target(connection.alias);
			if (!sameTarget(saved.identities[id]!.target!, target)) throw recordFailure(id, identityError(id, { target }));
			return connection.alias;
		},
		get activeId() {
			return saved.activeId;
		},
		get connections() {
			return catalog.connections;
		},
		get identityChange() {
			return pending.get(saved.activeId);
		},
		async switchTo(id: string) {
			await mutate(async () => {
				if (!catalog.connections.some((c) => c.id === id)) throw new Error("Unknown connection id");
				await persist({ ...saved, activeId: id });
				suspended.delete(id);
			});
		},
		wslDistributions: () => wsl.distributions(),
		wslUsers: (distro: string) => wsl.users(distro),
		addWsl: (target: WslTarget) =>
			mutate(async () => {
				if (platform !== "win32" || !validWslTarget(target)) throw new Error("Invalid WSL target");
				await wsl.validate(target);
				if (!(await wsl.users(target.distro)).users.includes(target.user)) throw new Error("Unknown WSL user");
				if (catalog.connections.some((c) => c.wsl?.distro === target.distro && c.wsl?.user === target.user))
					throw new Error("WSL connection already added");
				const entry: DesktopConnection = {
					id: `wsl:${randomUUID()}`,
					kind: "wsl",
					wsl: target,
					label: target.distro,
					detail: `${target.user} · WSL 2`,
				};
				await persist({
					...saved,
					connections: [...saved.connections, entry],
					identities: { ...saved.identities, [entry.id]: {} },
				});
				catalog.connections.push(entry);
				return entry;
			}),
		sshHosts: async () =>
			(await ssh.hosts()).map((host) => ({ ...host, added: catalog.connections.some((c) => c.alias === host.alias) })),
		addSsh: (alias: string) =>
			mutate(async () => {
				if (platform === "win32" || alias.startsWith("-") || !(await ssh.hosts()).some((h) => h.alias === alias))
					throw new Error("Unknown SSH alias");
				if (catalog.connections.some((c) => c.alias === alias)) throw new Error("SSH alias already added");
				const target = await ssh.target(alias);
				const entry: DesktopConnection = {
					id: `ssh:${randomUUID()}`,
					kind: "ssh",
					alias,
					label: alias,
					detail: targetDetail(target),
					target,
				};
				await persist({
					...saved,
					connections: [...saved.connections, entry],
					identities: { ...saved.identities, [entry.id]: { target } },
				});
				catalog.connections.push(entry);
				return entry;
			}),
		remove: (id: string) =>
			mutate(async () => {
				const index = catalog.connections.findIndex((c) => c.id === id);
				if (id === "local" || id === saved.activeId || index < 0) throw new Error("Cannot remove this connection");
				const identities = { ...saved.identities };
				delete identities[id];
				await persist({ ...saved, connections: saved.connections.filter((c) => c.id !== id), identities });
				catalog.connections.splice(index, 1);
				pending.delete(id);
				metadata.delete(id);
				failures.delete(id);
			}),
		confirmIdentity: (id: string) =>
			mutate(async () => {
				const change = pending.get(id),
					identity = saved.identities[id];
				if (id !== saved.activeId || !change || !identity) throw new Error("No active identity change to confirm");
				const target = change.actual.target ?? identity.target;
				// A new SSH target has no verified environment identity until its next welcome.
				const nextIdentity = {
					target,
					...(change.actual.environmentId ? { environmentId: change.actual.environmentId } : {}),
				};
				const entries = saved.connections.map((c) =>
					c.id === id ? { ...c, ...(target ? { target, detail: targetDetail(target) } : {}) } : c,
				);
				await persist({ ...saved, connections: entries, identities: { ...saved.identities, [id]: nextIdentity } });
				const entry = catalog.connections.find((c) => c.id === id);
				if (entry && target) {
					entry.target = target;
					entry.detail = targetDetail(target);
				}
				pending.delete(id);
				failures.delete(id);
			}),
		async resolveTarget(id: string): Promise<RemoteTarget | undefined> {
			const connection = catalog.connections.find((c) => c.id === id);
			if (connection?.kind !== "ssh" && connection?.kind !== "wsl") return catalog.resolveTarget(id);
			if (suspended.has(id)) throw new TargetError("Stop not confirmed", "other", true);
			failures.delete(id);
			metadata.delete(id);
			try {
				if (pending.has(id)) throw new TargetError("Remote environment identity changed", "identity_changed", true);
				const target = connection.kind === "ssh" ? await ssh.target(connection.alias!) : undefined;
				const identity = saved.identities[id]!;
				if (target && (!identity.target || !sameTarget(identity.target, target))) throw identityError(id, { target });
				emit({ connectionId: id, state: "connecting", step: "starting" });
				if (suspended.has(id)) throw new TargetError("Stop not confirmed", "other", true);
				const starting = connection.kind === "wsl" ? wsl.start(connection.wsl!) : ssh.start(connection.alias!);
				starts.set(id, starting);
				const started = await starting.finally(() => {
					if (starts.get(id) === starting) starts.delete(id);
				});
				metadata.set(id, { persistent: started.persistent, ...(started.warning ? { warning: started.warning } : {}) });
				emit({ connectionId: id, state: "connecting", step: "bridging" });
				return {
					spawn: connection.kind === "wsl" ? wsl.bridge(connection.wsl!) : ssh.bridge(connection.alias!),
					token: async () => started.token,
				};
			} catch (error) {
				throw recordFailure(id, error);
			}
		},
		async inspectWelcome(
			id: string,
			welcome: Extract<ServerFrame, { kind: "welcome" }>,
		): Promise<TargetError | undefined> {
			try {
				return await mutate(async () => {
					const identity = saved.identities[id];
					if (!identity) return undefined;
					if (pending.has(id)) return new TargetError("Remote environment identity changed", "identity_changed", true);
					const actual = welcome.environment?.id;
					if (typeof actual !== "string" || !actual)
						return new TargetError("Invalid remote environment identity", "other", true);
					if (identity.environmentId && identity.environmentId !== actual)
						return identityError(id, { target: identity.target, environmentId: actual });
					if (!identity.environmentId)
						await persist({
							...saved,
							identities: { ...saved.identities, [id]: { ...identity, environmentId: actual } },
						});
					if (typeof welcome.environment?.argonVersion === "string") versions.set(id, welcome.environment.argonVersion);
					return undefined;
				}).then((error) => (error ? recordFailure(id, error) : undefined));
			} catch (error) {
				return recordFailure(id, error);
			}
		},
		mergeLink(state: DesktopLinkState): DesktopLinkState {
			if (state.state === "connected") return { ...state, ...metadata.get(state.connectionId) };
			if (state.state === "lost")
				return (
					failures.get(state.connectionId) ?? {
						...state,
						failure:
							state.reason === "link timeout"
								? "link_timeout"
								: state.reason.startsWith("unreachable")
									? "unreachable"
									: "remote_ended",
					}
				);
			return state;
		},
	};
}
