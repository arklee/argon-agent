import { expect, it, vi } from "vitest";
import { ExecSessionManager } from "../src/exec-session-manager.ts";
import { WindowsAclHost } from "../src/sandbox-windows.ts";
import type { AclSandboxSpawnOptions } from "../vendor/dsh-sandbox-windows-acl/src/index.ts";

function fixture() {
	const host = new WindowsAclHost();
	const disposals: ReturnType<typeof vi.fn>[] = [];
	const children: { finish: () => void; terminate: ReturnType<typeof vi.fn>; options: AclSandboxSpawnOptions }[] = [];
	class AclSandbox {
		dispose = vi.fn();
		init() {
			disposals.push(this.dispose);
		}
		spawn(options: AclSandboxSpawnOptions) {
			let finish!: () => void;
			const done = new Promise<void>((resolve) => {
				finish = resolve;
			});
			const terminate = vi.fn(finish);
			children.push({ finish, terminate, options });
			return {
				terminate,
				wait: async () => {
					await done;
					return { exitCode: 0 };
				},
			};
		}
	}
	Object.assign(host, { loadModule: async () => ({ AclSandbox, workspaceWriteSid: String, tempWriteSid: String }) });
	return { host, children, disposals };
}

it("streams concurrent jobs and keeps replaced and forgotten ACL entries until their last exit", async () => {
	const { host, children, disposals } = fixture();
	const onData = vi.fn();
	const start = (mode: "workspace-write" | "read-only") => host.exec(["cmd"], process.cwd(), "s", mode, { onData });
	const first = start("workspace-write");
	const second = start("workspace-write");
	const third = start("read-only");
	try {
		await vi.waitFor(() => expect(children).toHaveLength(3));
		expect(children.every((c) => c.options.job)).toBe(true);
		children[0]?.options.onData?.(Buffer.from("access "), "stdout");
		children[0]?.options.onData?.(Buffer.from("is denied"), "stderr");
		expect(onData).toHaveBeenCalledTimes(2);
		host.forget("s");
		children[1]?.finish();
		await second;
		expect(disposals).toHaveLength(2);
		for (const dispose of disposals) expect(dispose).not.toHaveBeenCalled();
		children[0]?.finish();
		expect((await first).outputTail).toBe("access is denied");
		expect(disposals[0]).toHaveBeenCalledOnce();
		expect(disposals[1]).not.toHaveBeenCalled();
		children[2]?.finish();
		await third;
		expect(disposals[1]).toHaveBeenCalledOnce();
	} finally {
		for (const child of children) child.finish();
		host.dispose();
	}
});

it("terminates the job on write_stdin terminate and on timeout", async () => {
	const { host, children } = fixture();
	const manager = new ExecSessionManager(() => {});
	try {
		const result = await manager.start(
			(signal, onData) => host.exec(["cmd"], ".", "s", "read-only", { signal, onData }),
			{ yield_time_ms: 250 },
		);
		if (result.session_id === undefined) throw new Error("expected live command");
		await manager.poll({ session_id: result.session_id, terminate: true });
		expect(children[0]?.terminate).toHaveBeenCalledOnce();
		await expect(host.exec(["cmd"], ".", "s", "read-only", { timeout: 0.01, onData() {} })).rejects.toThrow(
			"timeout:0.01",
		);
		expect(children[1]?.terminate).toHaveBeenCalledOnce();
	} finally {
		for (const child of children) child.finish();
		host.dispose();
	}
});
