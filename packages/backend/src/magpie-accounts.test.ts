import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { startMagpie } from "magpie-pi/embed";
import { expect, it, vi } from "vitest";
import { MagpieHost } from "./magpie-host.ts";

it.each([true, false])("syncs host account providers with multiAccount=%s", async (multiAccount) => {
	const home = mkdtempSync(join(tmpdir(), "argon-magpie-accounts-"));
	writeFileSync(join(home, "plugins.json"), JSON.stringify({ enabled: true, bunMirror: "github" }));
	const base = { id: "magpie-x", name: "X", magpie: { base: "x", account: "x", multiAccount: true } };
	const extra = {
		id: "magpie-x@abc123",
		name: "X",
		magpie: { base: "x", account: "x#abc123", label: "Alice", multiAccount: true },
	};
	let providers = [base];
	const fixture = {
		providers,
		errors: [],
		multiAccount: multiAccount ? true : undefined,
		accountProvider: vi.fn(async () => extra),
		listProviders: vi.fn(async () => providers),
		signOut: vi.fn(async () => {
			providers = [base];
		}),
		accounts: () => providers.map((p) => ({ providerId: p.id, usage: true, checkin: true })),
		usage: vi.fn(async () => ({})),
		checkin: vi.fn(async () => ({})),
		close: vi.fn(async () => {}),
	};
	const runtime = {
		registerNativeProvider: vi.fn(),
		unregisterProvider: vi.fn(),
		getProviderAuthStatus: () => ({ configured: true }),
	};
	const host = new MagpieHost(runtime, home, vi.fn(), vi.fn(), {
		state: () => home,
		env: { MAGPIE_PI_BUN: "bun" },
		findBun: async () => undefined,
		startMagpie: (async () => fixture) as unknown as typeof startMagpie,
		manager: () => ({ list: async () => [], search: vi.fn(), mutate: vi.fn() }),
	});
	try {
		await host.start();
		expect(host.supportsMultiAccount(base.id)).toBe(multiAccount);
		if (!multiAccount) {
			await expect(host.addAccount(extra.id)).rejects.toMatchObject({ code: "bad_request" });
			await host.syncAccounts();
			expect(fixture.listProviders).not.toHaveBeenCalled();
			return;
		}
		await host.addAccount(extra.id);
		expect(host.isPluginProvider(extra.id)).toBe(true);
		expect(host.accountMetadata(extra.id)).toEqual({ base: base.id, label: "Alice" });
		providers = [base, extra];
		await host.syncAccounts();
		await host.accountUsage(extra.id);
		expect(fixture.usage).toHaveBeenCalledWith(extra.id);
		await host.checkin(extra.id);
		expect(fixture.checkin).toHaveBeenCalledWith(extra.id);
		await host.removeAccount(extra.id);
		await host.syncAccounts();
		expect(fixture.signOut).toHaveBeenCalledWith(extra.id);
		expect(host.isPluginProvider(extra.id)).toBe(false);
		expect(runtime.unregisterProvider).toHaveBeenCalledWith(extra.id);
	} finally {
		await host.dispose();
		rmSync(home, { recursive: true, force: true });
	}
});
