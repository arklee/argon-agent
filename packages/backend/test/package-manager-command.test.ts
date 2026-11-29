import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import { configureSessionPackageManager, selectPackageManager } from "../src/package-manager-command.ts";

const roots: string[] = [];
function setup() {
	const root = mkdtempSync(join(tmpdir(), "argon-pm-command-"));
	roots.push(root);
	return root;
}
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("selects configured commands before npm, then available Bun, then download", async () => {
	const root = setup();
	const deps = {
		commandAvailable: vi.fn(() => true),
		bunForPackages: vi.fn(async () => ({ kind: "bun-system" as const, command: "/bin/bun", version: "1.4.5" })),
	};
	writeFileSync(join(root, "settings.json"), JSON.stringify({ npmCommand: ["wrapper", "--", "bun"] }));
	expect(await selectPackageManager(root, deps)).toEqual({ kind: "configured", command: "wrapper" });
	expect(deps.commandAvailable).not.toHaveBeenCalled();
	rmSync(join(root, "settings.json"));
	expect((await selectPackageManager(root, deps)).kind).toBe("npm");
	expect(deps.bunForPackages).not.toHaveBeenCalled();
	deps.commandAvailable.mockReturnValue(false);
	expect(await selectPackageManager(root, deps)).toMatchObject({ kind: "bun-system", version: "1.4.5" });
	expect(
		await selectPackageManager(root, {
			...deps,
			bunForPackages: async () => ({ kind: "bun-managed", command: "/managed/bun" }),
		}),
	).toMatchObject({ kind: "bun-managed" });
	expect(await selectPackageManager(root, { ...deps, bunForPackages: async () => undefined })).toEqual({
		kind: "bun-download",
	});
});

it("keeps the session override through actual SDK reload, trust changes and setters, and honors newly configured commands", async () => {
	const root = setup();
	const settings = SettingsManager.create(root, root, { projectTrusted: false });
	await configureSessionPackageManager(settings, root, {
		commandAvailable: () => false,
		bunForPackages: async () => ({ kind: "bun-managed", command: "/managed/bun" }),
	});
	expect(settings.getNpmCommand()).toEqual(["/managed/bun"]);
	await settings.reload();
	expect(settings.getNpmCommand()).toEqual(["/managed/bun"]);
	settings.setProjectTrusted(true);
	expect(settings.getNpmCommand()).toEqual(["/managed/bun"]);
	settings.setPackages([]);
	await settings.flush();
	expect(settings.getNpmCommand()).toEqual(["/managed/bun"]);
	expect(settings.getGlobalSettings().npmCommand).toBeUndefined();
	writeFileSync(join(root, "settings.json"), JSON.stringify({ npmCommand: ["custom", "args"] }));
	await settings.reload();
	expect(settings.getNpmCommand()).toEqual(["custom", "args"]);
});

it("sessions with no installed runtime retain pi's default and never download", async () => {
	const root = setup();
	const deps = {
		commandAvailable: () => false,
		bunForPackages: vi.fn(async () => undefined),
		ensureManagedBun: vi.fn(),
	};
	const settings = SettingsManager.create(root, root, { projectTrusted: false });
	await configureSessionPackageManager(settings, root, deps);
	await settings.reload();
	expect(settings.getNpmCommand()).toBeUndefined();
	expect(deps.ensureManagedBun).not.toHaveBeenCalled();
});
