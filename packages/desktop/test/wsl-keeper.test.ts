import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it.skipIf(process.platform !== "linux")(
	"deduplicates keepers and releases readiness when the owner stops",
	async () => {
		const home = await mkdtemp(join(tmpdir(), "argon-wsl-keeper-"));
		const run = join(home, "run");
		await mkdir(run, { mode: 0o700 });
		const owner = await open(join(run, "owner.lock"), "wx", 0o600);
		const acquire = spawn("flock", ["-n", "3"], { stdio: ["ignore", "ignore", "ignore", owner.fd] });
		expect((await once(acquire, "exit"))[0]).toBe(0);
		await writeFile(join(run, "service.json"), JSON.stringify({ pid: process.pid, startedAt: "test-instance" }), {
			mode: 0o600,
		});
		const path = fileURLToPath(new URL("../src/wsl-keeper.mjs", import.meta.url));
		const first = spawn(process.execPath, [path, home, String(process.pid)], { stdio: "pipe" });
		const exited = once(first, "exit");
		try {
			let ready: unknown;
			for (let i = 0; i < 100; i++) {
				try {
					ready = JSON.parse(await readFile(join(run, "wsl-keeper.json"), "utf8"));
					break;
				} catch {
					await delay(30);
				}
			}
			expect(ready).toMatchObject({ pid: first.pid, backendPid: process.pid, startedAt: "test-instance" });
			const duplicate = spawn(process.execPath, [path, home, String(process.pid)], { stdio: "pipe" });
			expect((await once(duplicate, "exit"))[0]).toBe(0);
			expect(first.exitCode).toBeNull();
			await owner.close();
			expect((await exited)[0]).toBe(0);
			await expect(readFile(join(run, "wsl-keeper.json"))).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			first.kill();
			await owner.close();
			await rm(home, { recursive: true, force: true });
		}
	},
	10000,
);
