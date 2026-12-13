import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { ExecSessionManager } from "./exec-session-manager.ts";
import { ORPHANS_STOPPED, spawnSandboxedArgv } from "./sandbox-driver.ts";

// Orphan zombies can remain until the system reaper runs, notably in containers.
function running(pid: number, group: number) {
	try {
		const [pgid, state] = execFileSync("ps", ["-o", "pgid=,stat=", "-p", String(pid)], { encoding: "utf8" })
			.trim()
			.split(/\s+/);
		return Number(pgid) === group && !state?.startsWith("Z");
	} catch (error) {
		if ((error as { status?: number }).status === 1) return false;
		throw error;
	}
}

function cleanup(pid: number, group: number) {
	if (!pid || !running(pid, group)) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

const pids = (output: string) => (output.match(/^(\d+) (\d+)/)?.slice(1) ?? []).map(Number);

describe.skipIf(process.platform === "win32")("managed Unix processes", () => {
	it("does not report leftover processes for a command that leaves none", async () => {
		let output = "";
		const result = await spawnSandboxedArgv(["/bin/sh", "-c", "echo hi"], process.cwd(), {
			cleanupGroup: true,
			onData: (chunk) => {
				output += chunk;
			},
		});
		expect(result.exitCode).toBe(0);
		expect(output).toBe("hi\n");
	});

	it.each(["terminate", "dispose", "shell exit"])("%s stops both shell and child", async (action) => {
		const manager = new ExecSessionManager(() => {});
		let output = "";
		const argv = ["/bin/sh", "-c", `sleep 15 & echo "$$ $!"; ${action === "shell exit" ? "exit 0" : "wait"}`];
		try {
			const result = await manager.start(
				(signal, send) =>
					spawnSandboxedArgv(argv, process.cwd(), {
						signal,
						cleanupGroup: true,
						onData(chunk) {
							output += chunk;
							send(chunk);
						},
					}),
				{ yield_time_ms: action === "shell exit" ? 2000 : 250 },
			);
			await vi.waitFor(() => expect(output).toMatch(/^\d+ \d+\n/));
			const [shell = 0, child = 0] = pids(output);
			if (action === "shell exit") {
				expect(result.exit_code).toBe(0);
				await vi.waitFor(() => expect(output).toContain(ORPHANS_STOPPED));
			} else {
				expect(running(shell, shell)).toBe(true);
				expect(running(child, shell)).toBe(true);
				if (action === "terminate") {
					const stop = await manager.poll({ session_id: result.session_id!, terminate: true });
					expect(stop.exit_code).toBe(143);
				} else await manager.dispose();
			}
			expect(manager.hasActive).toBe(false);
			if (action !== "shell exit") expect(output).not.toContain(ORPHANS_STOPPED);
			await vi.waitFor(() => {
				expect(running(shell, shell)).toBe(false);
				expect(running(child, shell)).toBe(false);
			});
		} finally {
			const [shell = 0, child = 0] = pids(output);
			cleanup(child, shell);
			cleanup(shell, shell);
			await manager.dispose();
		}
	});

	it("bounds pipe drainage when a separate group inherits stdout", async () => {
		const script = `const child = require('node:child_process').spawn('sleep', ['10'], { detached: true, stdio: 'inherit' });
			console.log(child.pid); child.unref();`;
		let output = "";
		try {
			const result = await spawnSandboxedArgv([process.execPath, "-e", script], process.cwd(), {
				cleanupGroup: true,
				onData: (chunk) => {
					output += chunk;
				},
				timeout: 2,
			});
			expect(result.exitCode).toBe(0);
			expect(running(Number(output), Number(output))).toBe(true);
		} finally {
			cleanup(Number(output), Number(output));
		}
	});
});
