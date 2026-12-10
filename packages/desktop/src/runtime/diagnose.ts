import type {
	DesktopFixStep,
	DesktopLinkFailure,
	DesktopRemedy,
	DesktopRemoteStatus,
	DesktopRuntimeInfo,
} from "@argon/shared";

export interface DiagnoseInput {
	connectionId: string;
	link: { failure?: DesktopLinkFailure; reason?: string } | "connected";
	runtime?: DesktopRuntimeInfo;
	desktopVersion?: string;
	cached: boolean;
	distConfigured?: boolean;
	progress?: DesktopRemoteStatus["progress"];
	failed?: { step: DesktopFixStep; message: string };
}

/** Remedies that run the installer when the remote is not already on this desktop's runtime (repair always does). */
export function remedyInstalls(remedy: DesktopRemedy | undefined, runtime: DesktopRuntimeInfo | undefined): boolean {
	if (remedy === "install" || remedy === "repair") return true;
	if (remedy !== "update_restart" && remedy !== "force_restart") return false;
	// force_restart installs first so `stop --force` comes from a CLI that has it (older runtimes do not).
	return !!runtime?.available && runtime.installedVersion !== runtime.available.version;
}

export function diagnose(input: DiagnoseInput): DesktopRemoteStatus {
	const runtime = input.runtime;
	const result: DesktopRemoteStatus = {
		connectionId: input.connectionId,
		blocking: false,
		interrupts: false,
		versions: {
			...(input.desktopVersion ? { desktop: input.desktopVersion } : {}),
			...(runtime?.remoteVersion ? { running: runtime.remoteVersion } : {}),
			...(runtime?.installedVersion ? { installed: runtime.installedVersion } : {}),
		},
		...(input.progress ? { progress: input.progress } : {}),
		// A fix failure only matters until the link comes up again.
		...(input.failed && input.link !== "connected" ? { failed: input.failed } : {}),
	};
	const linkFailure = input.link === "connected" ? undefined : input.link.failure;
	const reason = input.link === "connected" ? undefined : input.link.reason;
	const failed = input.link === "connected" ? undefined : input.failed;
	if (linkFailure === "runtime_missing") {
		result.issue = "not_installed";
		result.remedy = "install";
		result.blocking = true;
	} else if (linkFailure === "incompatible") {
		result.issue = "incompatible";
		// ssh.ts / wsl.ts prefix the reason with the side that must upgrade.
		result.upgrade = reason?.startsWith("desktop:") ? "desktop" : "remote";
		result.remedy = result.upgrade === "desktop" ? "update_app" : "update_restart";
		result.interrupts = result.upgrade === "remote";
		result.blocking = true;
	} else if (linkFailure === "unsupported") {
		result.issue = "unsupported";
		result.blocking = true;
	} else if (linkFailure === "unreachable" || linkFailure === "start_timeout" || linkFailure === "stop_unconfirmed") {
		result.issue = "stuck";
		result.remedy = "force_restart";
		result.interrupts = true;
		result.blocking = true;
	} else if (
		linkFailure === "service_failed" ||
		(linkFailure === "other" && /invalid (remote|wsl) start response/i.test(reason ?? ""))
	) {
		result.issue = "broken";
		result.remedy = "repair";
		result.interrupts = true;
		result.blocking = true;
	} else if (linkFailure) {
		result.issue = "ssh";
		result.remedy = "retry";
		result.failure = linkFailure;
		result.blocking = true;
	} else if (failed && /^(Unsupported remote|Missing remote commands:)/.test(failed.message)) {
		result.issue = "unsupported";
		result.blocking = true;
	} else if (failed?.step === "stopping" || failed?.step === "force_stopping") {
		result.issue = "stuck";
		result.remedy = "force_restart";
		result.interrupts = true;
		result.blocking = true;
	} else if (failed) {
		result.issue = "broken";
		result.remedy = "repair";
		result.interrupts = true;
		result.blocking = true;
	} else if (input.link === "connected" && runtime?.status === "update_available") {
		result.issue = "update_available";
		result.remedy = "update_restart";
	} else if (input.link === "connected" && runtime?.status === "restart_required") {
		result.issue = "restart_required";
		result.remedy = "restart";
	}
	if (remedyInstalls(result.remedy, runtime) && !input.cached && !input.distConfigured && runtime?.available)
		result.download = runtime.available;
	return result;
}
