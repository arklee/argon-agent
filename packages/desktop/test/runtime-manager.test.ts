import { expect, it, vi } from "vitest";
import { createRuntimeManager } from "../src/runtime/manager.ts";

function fixture() {
	const artifact = {
		platform: "linux" as const,
		arch: "x64" as const,
		file: "argon-runtime-1.2.3-linux-x64.tar.gz",
		size: 20,
		sha256: "a".repeat(64),
		glibcMin: "2.28",
		nodeVersion: "24.0.0",
	};
	const options = {
		source: {
			manifest: vi.fn(async () => ({
				schema: 1 as const,
				version: "1.2.3",
				protocolVersion: 2,
				minProtocolVersion: 2,
				artifacts: [artifact],
			})),
			artifact: vi.fn(async () => "/private/cache"),
		},
		transport: {
			probe: vi.fn(async () => "os=linux\narch=x64\nglibc=2.31\nmissing=\ncurrent=dev"),
			upload: vi.fn(async () => {}),
			bootstrap: vi.fn(async () => {}),
			restart: vi.fn(async () => {}),
		},
		authorize: vi.fn(async () => "host"),
		emit: vi.fn(),
		changed: vi.fn(),
		reload: vi.fn(),
		suspend: vi.fn(),
		stopped: vi.fn(async () => {}),
	};
	return { options, manager: createRuntimeManager(options) };
}
it("installs without stopping the old service and retains the update until a new welcome", async () => {
	const { options, manager } = fixture();
	manager.remoteVersion("ssh:test", "1.2.2");
	await manager.install("ssh:test");
	expect(options.emit.mock.calls.map(([state]) => state.phase)).toEqual([
		"probing",
		"downloading",
		"uploading",
		"installing",
		"done",
	]);
	expect(options.transport.restart).not.toHaveBeenCalled();
	expect(manager.info("ssh:test")).toMatchObject({
		available: { version: "1.2.3", size: 20 },
		remoteVersion: "1.2.2",
		updateAvailable: true,
	});
	manager.remoteVersion("ssh:test", "1.2.3");
	expect(manager.info("ssh:test").updateAvailable).toBe(false);
});
it("fails unsupported probes before upload and never exposes filesystem errors", async () => {
	const { options, manager } = fixture();
	options.transport.probe.mockResolvedValue("os=linux\narch=x64\nglibc=\nmissing=");
	await expect(manager.install("ssh:test")).rejects.toThrow("glibc is required");
	expect(options.transport.upload).not.toHaveBeenCalled();
	options.authorize.mockRejectedValue(new Error("EACCES /private/token=secret"));
	await expect(manager.install("ssh:test")).rejects.toThrow("Runtime operation failed");
	expect(JSON.stringify(options.emit.mock.calls)).not.toContain("secret");
});
it("suspends reconnect before stop and reloads only after confirmed stop", async () => {
	const { options, manager } = fixture();
	options.transport.restart.mockRejectedValueOnce(new Error("Stop not confirmed"));
	await expect(manager.restart("ssh:test")).rejects.toThrow("Stop not confirmed");
	expect(options.suspend.mock.calls).toEqual([["ssh:test", true]]);
	expect(options.reload).not.toHaveBeenCalled();
	await manager.restart("ssh:test");
	expect(options.suspend.mock.calls.at(-1)).toEqual(["ssh:test", false]);
	expect(options.reload).toHaveBeenCalledWith("ssh:test", true);
});
it("serializes install and restart on the same connection", async () => {
	const { options, manager } = fixture();
	let release!: () => void;
	options.transport.bootstrap.mockImplementationOnce(
		() =>
			new Promise<void>((resolve) => {
				release = resolve;
			}),
	);
	const install = manager.install("ssh:test");
	await vi.waitFor(() => expect(options.transport.bootstrap).toHaveBeenCalled());
	const restart = manager.restart("ssh:test");
	await Promise.resolve();
	expect(options.transport.restart).not.toHaveBeenCalled();
	release();
	await Promise.all([install, restart]);
	expect(options.transport.restart).toHaveBeenCalledOnce();
});

it("keeps a stopped environment suspended and switches away only after confirmed shutdown", async () => {
	const { options, manager } = fixture();
	options.transport.restart.mockRejectedValueOnce(new Error("Stop not confirmed"));
	await expect(manager.stop("wsl:test")).rejects.toThrow("Stop not confirmed");
	expect(options.stopped).not.toHaveBeenCalled();
	await manager.stop("wsl:test");
	expect(options.stopped).toHaveBeenCalledWith("wsl:test");
	expect(options.reload).not.toHaveBeenCalled();
	expect(options.suspend.mock.calls.every(([, value]) => value === true)).toBe(true);
});
