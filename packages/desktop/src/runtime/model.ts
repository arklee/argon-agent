import type { DesktopRuntimeStatus } from "@argon/shared";
import { type RuntimeArtifact, versionAtLeast } from "../../../backend/src/remote/install/manifest.ts";

export function parseProbe(text: string): Record<string, string> {
	const result: Record<string, string> = {};
	for (const line of text.split(/\r?\n/)) {
		const index = line.indexOf("=");
		if (index > 0) result[line.slice(0, index)] = line.slice(index + 1).trim();
	}
	return result;
}
export function unsupported(probe: Record<string, string>, artifact?: RuntimeArtifact): string | undefined {
	if (probe.os !== "linux") return "Unsupported remote OS: Linux is required";
	if (probe.arch !== "x64" && probe.arch !== "arm64")
		return "Unsupported remote architecture: x64 or arm64 is required";
	if (!artifact) return "No runtime artifact for this architecture";
	if (!/^\d+\.\d+$/.test(probe.glibc ?? ""))
		return "Unsupported remote libc: glibc is required (musl is not supported)";
	if (!versionAtLeast(probe.glibc!, artifact.glibcMin))
		return `Remote glibc ${probe.glibc} is below required ${artifact.glibcMin}`;
	if (probe.missing) return `Missing remote commands: ${probe.missing.replace(/[^a-zA-Z0-9 ,_-]/g, "").slice(0, 160)}`;
}
export function updateAvailable(available?: string, remote?: string): boolean {
	const parse = (v: string) => {
		const parsed =
			/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
				v,
			);
		if (parsed?.[4]?.split(".").some((part) => /^0\d+$/.test(part))) return null;
		return parsed;
	};
	const a = parse(available ?? ""),
		b = parse(remote ?? "");
	if (!a || !b) return false;
	for (let i = 1; i <= 3; i++) if (BigInt(a[i]!) !== BigInt(b[i]!)) return BigInt(a[i]!) > BigInt(b[i]!);
	if (!a[4] || !b[4]) return !a[4] && !!b[4];
	const x = a[4].split("."),
		y = b[4].split(".");
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const p = x[i],
			q = y[i];
		if (p === q) continue;
		if (p === undefined || q === undefined) return q === undefined;
		const pn = /^\d+$/.test(p),
			qn = /^\d+$/.test(q);
		return pn && qn ? BigInt(p) > BigInt(q) : pn !== qn ? !pn : p > q;
	}
	return false;
}

export function deriveRuntimeStatus(available?: string, running?: string, installed?: string): DesktopRuntimeStatus {
	if (!running && !installed) return "unknown";
	if (running === "dev" || installed === "dev") return "dev";
	// If disk `.argon/current` already points to a newer release than the running daemon, only a restart is needed.
	if (installed && running && installed !== running && updateAvailable(installed, running)) {
		if (!available || !updateAvailable(available, installed)) return "restart_required";
	}
	if (!available) return "unknown";
	const current = running ?? installed;
	if (!current) return "unknown";
	if (updateAvailable(available, current)) {
		if (installed === available && running && running !== available) return "restart_required";
		return "update_available";
	}
	if (updateAvailable(current, available)) return "ahead";
	if (current === available) return "up_to_date";
	return "unknown";
}

export function resumeOffset(output: string, size: number): number {
	const value = output.trim();
	const offset = Number(value);
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(offset) || offset < 0 || offset > size)
		throw new Error("Invalid remote staging size; remove the stale staging file before retrying");
	return offset;
}
export function installExitMessage(code: number | null): string {
	return (
		(
			{
				2: "Invalid runtime installation arguments",
				4: "Remote runtime is unsupported",
				5: "Another runtime installation holds the lock",
				7: "Remote runtime package is corrupt; retry installation",
				8: "A different package with this version is already installed",
			} as Record<number, string>
		)[code ?? 1] ?? "Remote runtime installation failed"
	);
}
