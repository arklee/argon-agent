import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { type RemoteTarget, TargetError } from "../../backend/src/remote/gateway.ts";
import { CliError } from "../../backend/src/remote/runtime/errors.ts";
import { type Layout, prepare, readService, type ServiceInfo } from "../../backend/src/remote/runtime/layout.ts";
import { type OwnerLock, tryAcquire } from "../../backend/src/remote/runtime/lock.ts";

export interface LocalServiceDependencies {
	prepare(home: string): Promise<Layout>;
	acquire(path: string): Promise<OwnerLock | undefined>;
	readService(paths: Layout): Promise<ServiceInfo | undefined>;
	readToken(path: string): Promise<string>;
	probe(socket: string): Promise<boolean>;
	warn(message: string): void;
}

export async function probeSocket(path: string): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = connect(path);
		const finish = (reachable: boolean) => {
			socket.destroy();
			resolve(reachable);
		};
		socket.setTimeout(500, () => finish(false));
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
	});
}

export type LocalDecision =
	| { mode: "embedded" }
	| { mode: "service"; target: RemoteTarget }
	| { mode: "service"; error: TargetError };

/** Serializes reconnects and retains the owning descriptor until main exits. Never cleans run/. */
export function createLocalService(
	home: string,
	bridgePath: string,
	env: NodeJS.ProcessEnv,
	platform = process.platform,
	dependencies: Partial<LocalServiceDependencies> = {},
) {
	const deps: LocalServiceDependencies = {
		prepare,
		acquire: tryAcquire,
		readService,
		readToken: (path) => readFile(path, "utf8"),
		probe: probeSocket,
		warn: (message) => console.error(message),
		...dependencies,
	};
	let owner: OwnerLock | undefined;
	let embedded = platform === "win32";
	let queue = Promise.resolve<LocalDecision>({ mode: "embedded" });
	async function decide(): Promise<LocalDecision> {
		if (embedded || owner) return { mode: "embedded" };
		let paths: Layout;
		try {
			paths = await deps.prepare(home);
		} catch (error) {
			// Without the run directory ownership cannot be checked, so neither start nor attach.
			const message = error instanceof Error ? error.message : String(error);
			return { mode: "service", error: new TargetError(message, "other", false) };
		}
		try {
			owner = await deps.acquire(paths.lock);
		} catch (error) {
			if (!(error instanceof CliError) || error.code !== "unsupported") throw error;
			deps.warn("Owner locking unavailable (requires flock or perl); starting embedded backend without a lock");
			embedded = true;
		}
		if (owner || embedded) {
			embedded = true;
			return { mode: "embedded" };
		}
		try {
			const service = await deps.readService(paths);
			const token = await deps.readToken(paths.token);
			if (service && token && (await deps.probe(service.socket))) {
				return {
					mode: "service",
					target: {
						spawn: {
							command: process.execPath,
							args: [bridgePath, "--socket", service.socket],
							env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
						},
						token: () => deps.readToken(paths.token),
					},
				};
			}
		} catch {
			// Incomplete startup/restart metadata is also unreachable; never expose token read errors.
		}
		return {
			mode: "service",
			error: new TargetError(`Another Argon service owns ${home} but does not answer`, "unreachable", false),
		};
	}
	return {
		resolve(): Promise<LocalDecision> {
			queue = queue.then(decide, decide);
			return queue;
		},
	};
}
