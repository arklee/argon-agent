import { describe, expect, it } from "vitest";
import { diagnose } from "../src/runtime/diagnose.ts";

describe("diagnose", () => {
	const base = { connectionId: "remote", cached: true };
	it.each([
		["auth", "ssh", "retry"],
		["auth_canceled", "ssh", "retry"],
		["host_key", "ssh", "retry"],
		["host_key_changed", "ssh", "retry"],
		["network", "ssh", "retry"],
		["wsl_missing", "ssh", "retry"],
		["wsl_keepalive", "ssh", "retry"],
		["link_timeout", "ssh", "retry"],
		["remote_ended", "ssh", "retry"],
		["identity_changed", "ssh", "retry"],
		["other", "ssh", "retry"],
		["runtime_missing", "not_installed", "install"],
		["incompatible", "incompatible", "update_restart"],
		["unreachable", "stuck", "force_restart"],
		["start_timeout", "stuck", "force_restart"],
		["stop_unconfirmed", "stuck", "force_restart"],
		["service_failed", "broken", "repair"],
		["unsupported", "unsupported", undefined],
	] as const)("maps %s", (failure, issue, remedy) => {
		const status = diagnose({ ...base, link: { failure } });
		expect(status.issue).toBe(issue);
		expect(status.remedy).toBe(remedy);
	});
	it("treats an invalid start response as broken", () => {
		const status = diagnose({ ...base, link: { failure: "other", reason: "Invalid remote start response" } });
		expect(status.issue).toBe("broken");
		expect(status.remedy).toBe("repair");
	});
	it("diagnoses connected runtime banners", () => {
		expect(
			diagnose({ ...base, link: "connected", runtime: { updateAvailable: true, status: "update_available" } }).remedy,
		).toBe("update_restart");
		expect(
			diagnose({ ...base, link: "connected", runtime: { updateAvailable: false, status: "restart_required" } }).remedy,
		).toBe("restart");
	});
	it("names the side that must upgrade", () => {
		const remote = diagnose({
			...base,
			link: { failure: "incompatible", reason: "remote: Remote protocol 1–2; desktop 4–4" },
		});
		expect(remote).toMatchObject({ upgrade: "remote", remedy: "update_restart", interrupts: true, blocking: true });
		const desktop = diagnose({
			...base,
			link: { failure: "incompatible", reason: "desktop: Remote protocol 8–9; desktop 4–4" },
		});
		expect(desktop).toMatchObject({ upgrade: "desktop", remedy: "update_app", interrupts: false });
	});
	it("asks for a download only when the remedy installs a package that is not cached", () => {
		const available = { version: "0.2.0", size: 100 };
		const stale = { updateAvailable: true, available, installedVersion: "0.1.0" };
		const current = { updateAvailable: false, available, installedVersion: "0.2.0" };
		expect(diagnose({ ...base, cached: false, link: { failure: "runtime_missing" }, runtime: stale }).download).toEqual(
			available,
		);
		expect(diagnose({ ...base, cached: true, link: { failure: "runtime_missing" }, runtime: stale }).download).toBe(
			undefined,
		);
		// force_restart only installs when the remote CLI may predate `stop --force`.
		expect(diagnose({ ...base, cached: false, link: { failure: "unreachable" }, runtime: stale }).download).toEqual(
			available,
		);
		expect(diagnose({ ...base, cached: false, link: { failure: "unreachable" }, runtime: current }).download).toBe(
			undefined,
		);
		expect(
			diagnose({ ...base, cached: false, link: { failure: "unreachable" }, distConfigured: true, runtime: stale })
				.download,
		).toBe(undefined);
	});
	it("turns a failed stop into stuck and forgets fix failures once connected", () => {
		const failed = { step: "stopping" as const, message: "Stop not confirmed" };
		expect(diagnose({ ...base, link: {}, failed })).toMatchObject({ issue: "stuck", remedy: "force_restart" });
		const connected = diagnose({ ...base, link: "connected", failed });
		expect(connected.blocking).toBe(false);
		expect(connected.failed).toBeUndefined();
	});
});
