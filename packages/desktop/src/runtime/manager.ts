import type {
	DesktopFixConsent,
	DesktopFixStep,
	DesktopInstallState,
	DesktopRemedy,
	DesktopRemoteStatus,
	DesktopRuntimeInfo,
	WslTarget,
} from "@argon/shared";
import bootstrapScript from "../../../backend/src/remote/install/bootstrap.sh?raw";
import probeScript from "../../../backend/src/remote/install/probe.sh?raw";
import { remedyInstalls } from "./diagnose.ts";
import { deriveRuntimeStatus, parseProbe, unsupported, updateAvailable } from "./model.ts";
import type { createPackageSource } from "./package.ts";
import type { createRuntimeTransport } from "./transport.ts";

export function createRuntimeManager(options: {
	source?: ReturnType<typeof createPackageSource>;
	transport: ReturnType<typeof createRuntimeTransport>;
	authorize: (id: string) => Promise<string | WslTarget>;
	emit: (state: DesktopInstallState) => void;
	changed: () => void;
	stopped?: (id: string) => Promise<void>;
	reload: (id: string, restart: boolean) => void;
	fixStatus?: (id: string, status: Partial<DesktopRemoteStatus>) => void;
	suspend: (id: string, suspended: boolean) => void | Promise<void>;
}) {
	const infos = new Map<string, DesktopRuntimeInfo>();
	const queues = new Map<string, Promise<void>>();
	const arches = new Map<string, string>();
	let manifest: Awaited<ReturnType<NonNullable<typeof options.source>["manifest"]>> | undefined;
	let manifestError = false;
	let loading: Promise<void> | undefined;
	function info(id: string): DesktopRuntimeInfo {
		let value = infos.get(id);
		if (!value) {
			value = { updateAvailable: false };
			infos.set(id, value);
		}
		// Before the probe tells the arch, any artifact is enough to offer the install (x64 first; sizes are close).
		const arch = arches.get(id);
		const artifact =
			arch !== undefined
				? manifest?.artifacts.find((a) => a.arch === arch)
				: (manifest?.artifacts.find((a) => a.arch === "x64") ?? manifest?.artifacts[0]);
		value.available = artifact && manifest ? { version: manifest.version, size: artifact.size } : undefined;
		value.updateAvailable = updateAvailable(value.available?.version, value.remoteVersion);
		value.status = deriveRuntimeStatus(value.available?.version, value.remoteVersion, value.installedVersion);
		value.manifestError = manifestError;
		return value;
	}
	async function refresh() {
		if (!options.source) return;
		if (!loading)
			loading = options.source
				.manifest()
				.then(
					(value) => {
						manifest = value;
						manifestError = false;
						options.changed();
					},
					(error) => {
						manifestError = true;
						options.changed();
						throw error;
					},
				)
				.finally(() => {
					loading = undefined;
				});
		await loading;
	}
	function emit(id: string, phase: DesktopInstallState["phase"], extra: Partial<DesktopInstallState> = {}) {
		const state = { connectionId: id, phase, ...extra };
		info(id).install = state;
		options.emit(state);
	}
	function serialize(id: string, action: () => Promise<void>) {
		const next = (queues.get(id) ?? Promise.resolve()).then(action);
		const tail = next.catch(() => {});
		queues.set(id, tail);
		void tail.then(() => {
			if (queues.get(id) === tail) queues.delete(id);
		});
		return next;
	}

	async function performInstall(
		id: string,
		reinstall = false,
		progress?: (step: DesktopFixStep) => Promise<void>,
	): Promise<void> {
		const alias = await options.authorize(id);
		await progress?.("probing");
		emit(id, "probing");
		const probe = parseProbe(await options.transport.probe(alias, probeScript, id));
		console.error("Remote service capabilities:", {
			linger: probe.linger === "yes" || probe.linger === "no" ? probe.linger : "",
			systemd_user: probe.systemd_user === "yes" ? "yes" : "",
		});
		if (probe.current) info(id).installedVersion = probe.current;
		arches.set(id, probe.arch ?? "");
		await refresh();
		if (!manifest || !options.source) throw new Error("No runtime package is available");
		const artifact = manifest.artifacts.find((a) => a.arch === probe.arch);
		const reason = unsupported(probe, artifact);
		if (reason || !artifact) throw new Error(reason ?? "No runtime artifact");
		const version = manifest.version;
		await progress?.("downloading");
		emit(id, "downloading", { done: 0, total: artifact.size });
		const path = await options.source.artifact(artifact, (done) =>
			emit(id, "downloading", { done, total: artifact.size }),
		);
		await options.authorize(id);
		await progress?.("uploading");
		emit(id, "uploading", { done: 0, total: artifact.size });
		await options.transport.upload(
			alias,
			artifact.file,
			path,
			artifact.size,
			(done) => emit(id, "uploading", { done, total: artifact.size }),
			id,
		);
		await progress?.("installing");
		emit(id, "installing");
		await options.transport.bootstrap(
			alias,
			bootstrapScript,
			[version, artifact.file, artifact.sha256, String(artifact.size)],
			id,
			reinstall,
		);
		info(id).installedVersion = version;
	}

	async function performRestart(id: string): Promise<void> {
		const alias = await options.authorize(id);
		emit(id, "restarting");
		await options.suspend(id, true);
		await options.transport.restart(alias, id);
		await options.suspend(id, false);
		emit(id, "done");
		options.reload(id, true);
	}
	function cachedFor(id: string): boolean {
		const version = info(id).available?.version;
		if (!version || !manifest || !options.source) return false;
		const arch = arches.get(id);
		const artifacts = arch ? manifest.artifacts.filter((a) => a.arch === arch) : manifest.artifacts;
		return artifacts.some((artifact) => options.source!.cached(version, artifact.file));
	}
	async function performFix(id: string, remedy: DesktopRemedy, consent: DesktopFixConsent): Promise<void> {
		if (remedy === "update_app") throw new Error("Update the desktop app to continue");
		const stops =
			remedy === "update_restart" || remedy === "restart" || remedy === "force_restart" || remedy === "repair";
		const force = remedy === "force_restart" || remedy === "repair";
		const installs =
			remedyInstalls(remedy, info(id)) && (remedy === "install" || remedy === "repair" || !!options.source);
		if (installs && !options.source) throw new Error("No runtime package is available");
		if (installs && !consent.download && !cachedFor(id)) throw new Error("Download consent is required");
		if (stops && !consent.interrupt) throw new Error("Interrupt consent is required");
		if (force && !consent.force) throw new Error("Force consent is required");
		let currentStep: DesktopFixStep = "probing";
		const step = async (value: DesktopFixStep) => {
			currentStep = value;
			options.fixStatus?.(id, { progress: { remedy, step: value }, failed: undefined });
		};
		let stopped = false;
		try {
			if (remedy === "retry") {
				await options.suspend(id, false);
				options.fixStatus?.(id, { progress: undefined, failed: undefined });
				options.reload(id, true);
				return;
			}
			await step("probing");
			// Install before stopping: the running service keeps working meanwhile, and the new CLI does the stop.
			if (installs && remedy !== "repair") await performInstall(id, false, step);
			if (stops) {
				await step(force ? "force_stopping" : "stopping");
				const target = await options.authorize(id);
				// Keep reconnects from starting the service again until the stop (and a reinstall) is done.
				await options.suspend(id, true);
				if (force) await options.transport.forceRestart(target, id);
				else await options.transport.restart(target, id);
				stopped = true;
				// The probe already ran; do not report it again after the stop (the UI's step list only moves forward).
				if (remedy === "repair")
					await performInstall(id, true, (value) => (value === "probing" ? Promise.resolve() : step(value)));
				await options.suspend(id, false);
			}
			await step("starting");
			await step("connecting");
			options.fixStatus?.(id, { progress: undefined, failed: undefined });
			emit(id, "done");
			options.reload(id, true);
		} catch (error) {
			// The service is down but the reinstall failed: let `start` try the release that is still current.
			if (stopped) await options.suspend(id, false);
			const message = safeMessage(error);
			options.fixStatus?.(id, { progress: undefined, failed: { step: currentStep, message } });
			throw new Error(message);
		}
	}
	return {
		info,
		cached: cachedFor,
		fix: (id: string, remedy: DesktopRemedy, consent: DesktopFixConsent) =>
			serialize(id, () => performFix(id, remedy, consent)),
		refresh,
		remoteVersion(id: string, version: string, installedVersion?: string) {
			const entry = info(id);
			entry.remoteVersion = version;
			if (installedVersion) entry.installedVersion = installedVersion;
			else if (!entry.installedVersion) entry.installedVersion = version;
			// Clear stale post-install banner once the restarted service matches the installed version.
			if (entry.install?.phase === "done" && entry.installedVersion === version) {
				entry.install = undefined;
			}
			if (!manifest && options.source) {
				void refresh().catch(() => {});
			}
			options.changed();
		},
		installedVersion(id: string, version: string) {
			info(id).installedVersion = version;
			options.changed();
		},
		clearInstallFailure(id: string) {
			const entry = infos.get(id);
			if (entry?.install?.phase === "failed") {
				entry.install = undefined;
				options.changed();
			}
		},
		install: (id: string) =>
			serialize(id, async () => {
				try {
					await performInstall(id);
					emit(id, "done");
					options.changed();
					options.reload(id, false);
				} catch (error) {
					// Only our fixed errors cross IPC; filesystem/network exceptions can contain paths or credentials.
					const message = safeMessage(error);
					emit(id, "failed", { message });
					throw new Error(message);
				}
			}),
		updateAndRestart: (id: string) =>
			serialize(id, async () => {
				try {
					await performInstall(id);
					options.changed();
					await performRestart(id);
				} catch (error) {
					const message = safeMessage(error);
					emit(id, "failed", { message });
					throw new Error(message);
				}
			}),
		stop: (id: string) =>
			serialize(id, async () => {
				try {
					const target = await options.authorize(id);
					emit(id, "stopping");
					await options.suspend(id, true);
					await options.transport.restart(target, id);
					emit(id, "done");
					await options.stopped?.(id);
				} catch (error) {
					const message = safeMessage(error);
					emit(id, "failed", { message });
					throw new Error(message);
				}
			}),
		restart: (id: string) =>
			serialize(id, async () => {
				try {
					await performRestart(id);
				} catch (error) {
					// Keep automatic start blocked after an unconfirmed stop; only an explicit retry may resume it.
					const message = safeMessage(error);
					emit(id, "failed", { message });
					throw new Error(message);
				}
			}),
	};
}
function safeMessage(error: unknown): string {
	const message = error instanceof Error ? error.message : "";
	return /^(Runtime |Remote |Unsupported remote |Missing remote commands: |No runtime |Invalid runtime |Invalid remote staging size; |Another runtime |A different package |SSH |WSL |Could not launch SSH$|Stop not confirmed$)/.test(
		message,
	) && !/[\r\n/\\]/.test(message)
		? message
		: "Runtime operation failed";
}
