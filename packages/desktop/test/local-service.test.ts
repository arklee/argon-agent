import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CliError } from "../../backend/src/remote/runtime/errors.ts";
import { layout, prepare, type ServiceInfo } from "../../backend/src/remote/runtime/layout.ts";
import { type OwnerLock, tryAcquire } from "../../backend/src/remote/runtime/lock.ts";
import { createLocalService, type LocalServiceDependencies, probeSocket } from "../src/local-service.ts";

const service: ServiceInfo = {
	pid: 123,
	version: "test",
	mode: "detached",
	persistent: false,
	socket: "/tmp/argon-test.sock",
	startedAt: "now",
};
function fixture() {
	const owner = { close: vi.fn() } as unknown as OwnerLock;
	const deps = {
		prepare: vi.fn(async () => layout("/home/argon")),
		acquire: vi.fn<LocalServiceDependencies["acquire"]>(async () => undefined),
		readService: vi.fn(async () => service),
		readToken: vi.fn(async () => "first-secret"),
		probe: vi.fn(async () => true),
		warn: vi.fn(),
	};
	const local = createLocalService("/home/argon", "/bridge.js", { PATH: "/bin" }, "linux", deps);
	return { local, deps, owner };
}

describe("local ownership decision", () => {
	it("keeps an acquired owner lock and never reattaches or releases it", async () => {
		const { local, deps, owner } = fixture();
		deps.acquire.mockResolvedValue(owner);
		expect(await local.resolve()).toEqual({ mode: "embedded" });
		expect(await local.resolve()).toEqual({ mode: "embedded" });
		expect(deps.acquire).toHaveBeenCalledExactlyOnceWith("/home/argon/run/owner.lock");
		expect(deps.readService).not.toHaveBeenCalled();
		expect(owner.close).not.toHaveBeenCalled();
	});

	it("attaches over the bridge and reads fresh tokens on each resolve and authentication", async () => {
		const { local, deps } = fixture();
		const first = await local.resolve();
		if (!("target" in first)) throw new Error("Expected service");
		expect(first.target.spawn).toEqual({
			command: process.execPath,
			args: ["/bridge.js", "--socket", service.socket],
			env: { PATH: "/bin", ELECTRON_RUN_AS_NODE: "1" },
		});
		expect(await first.target.token()).toBe("first-secret");
		deps.readToken.mockResolvedValue("rotated-secret");
		deps.readService.mockResolvedValue({ ...service, socket: "/tmp/new.sock" });
		const second = await local.resolve();
		if (!("target" in second)) throw new Error("Expected service");
		expect(second.target.spawn.args.at(-1)).toBe("/tmp/new.sock");
		expect(await second.target.token()).toBe("rotated-secret");
		expect(await first.target.token()).toBe("rotated-secret");
	});

	it("reports unreachable and can attach again on retry", async () => {
		const { local, deps } = fixture();
		deps.probe.mockResolvedValue(false);
		expect(await local.resolve()).toMatchObject({ mode: "service", error: { failure: "unreachable", fatal: false } });
		deps.probe.mockResolvedValue(true);
		expect(await local.resolve()).toHaveProperty("target");
	});

	it("treats missing or unreadable startup metadata as unreachable without exposing read errors", async () => {
		const { local, deps } = fixture();
		deps.readToken.mockRejectedValue(new Error("sensitive details"));
		const decision = await local.resolve();
		expect(decision).toMatchObject({ mode: "service", error: { failure: "unreachable" } });
		if ("error" in decision) expect(decision.error.message).not.toContain("sensitive");
	});

	it("falls back with a warning only for unsupported helpers", async () => {
		const { local, deps } = fixture();
		deps.acquire.mockRejectedValue(new CliError(4, "unsupported", "missing helpers"));
		expect(await local.resolve()).toEqual({ mode: "embedded" });
		await local.resolve();
		expect(deps.warn).toHaveBeenCalledOnce();
		expect(deps.acquire).toHaveBeenCalledOnce();
		const other = fixture();
		other.deps.acquire.mockRejectedValue(new Error("unsafe permissions"));
		await expect(other.local.resolve()).rejects.toThrow("unsafe permissions");
		expect(other.deps.warn).not.toHaveBeenCalled();
	});

	it("serializes retries when a service disappears and permanently selects embedded", async () => {
		const { local, deps, owner } = fixture();
		expect(await local.resolve()).toHaveProperty("target");
		deps.acquire.mockResolvedValue(owner);
		const decisions = await Promise.all([local.resolve(), local.resolve(), local.resolve()]);
		expect(decisions).toEqual(Array(3).fill({ mode: "embedded" }));
		expect(deps.acquire).toHaveBeenCalledTimes(2);
		expect(deps.probe).toHaveBeenCalledOnce();
		expect(owner.close).not.toHaveBeenCalled();
	});

	it("never attempts locking or reads service files on Windows", async () => {
		const { deps } = fixture();
		const local = createLocalService("C:/argon", "bridge.js", {}, "win32", deps);
		expect(await local.resolve()).toEqual({ mode: "embedded" });
		expect(deps.prepare).not.toHaveBeenCalled();
		expect(deps.acquire).not.toHaveBeenCalled();
	});
});

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it.skipIf(process.platform === "win32")("shares a real lock, preserves run files, then takes ownership", async () => {
	const home = await mkdtemp(join(tmpdir(), "argon-local-"));
	cleanups.push(() => rm(home, { recursive: true, force: true }));
	const paths = await prepare(home);
	const resident = await tryAcquire(paths.lock);
	expect(resident).toBeDefined();
	cleanups.push(() => resident!.close());
	const socket = join(home, "s.sock");
	const probe = vi.fn(async () => true);
	await writeFile(paths.service, JSON.stringify({ ...service, socket }));
	await writeFile(paths.token, "one");
	const files = await readdir(paths.run);
	const acquired: OwnerLock[] = [];
	cleanups.push(async () => {
		for (const lock of acquired) await lock.close();
	});
	const local = createLocalService(home, "/bridge.js", {}, process.platform, {
		probe,
		acquire: async (path) => {
			const lock = await tryAcquire(path);
			if (lock) acquired.push(lock);
			return lock;
		},
	});
	const first = await local.resolve();
	expect(first).toHaveProperty("target");
	await writeFile(paths.token, "two");
	if ("target" in first) expect(await first.target.token()).toBe("two");
	// Probe an absent socket for the real unreachable path; no listener is needed.
	probe.mockImplementation(() => probeSocket(socket));
	expect(await local.resolve()).toMatchObject({ mode: "service", error: { failure: "unreachable" } });
	expect(await readdir(paths.run)).toEqual(files);
	expect(await readFile(paths.token, "utf8")).toBe("two");
	await resident!.close();
	expect(await local.resolve()).toEqual({ mode: "embedded" });
	expect(await tryAcquire(paths.lock)).toBeUndefined();
});
