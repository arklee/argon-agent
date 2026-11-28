import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parseProbe } from "../src/runtime/model.ts";

const script = readFileSync(new URL("../../backend/src/remote/install/probe.sh", import.meta.url), "utf8");

it.each(["yes", "no", "failed", "missing"])("probes user services via sh -s: %s", (mode) => {
	const dir = mkdtempSync(join(tmpdir(), "argon-probe-"));
	try {
		for (const command of ["tr", "uname", "sed", "id"])
			symlinkSync(
				execFileSync("/bin/sh", ["-c", `command -v ${command}`], { encoding: "utf8" }).trim(),
				join(dir, command),
			);
		if (mode !== "missing") {
			writeFileSync(
				join(dir, "loginctl"),
				`#!/bin/sh\nprintf '%s\\n' ${mode === "failed" ? "yes" : mode}\nexit ${mode === "failed" ? 1 : 0}\n`,
				{ mode: 0o700 },
			);
			writeFileSync(join(dir, "systemctl"), `#!/bin/sh\necho ignored\nexit ${mode === "failed" ? 1 : 0}\n`, {
				mode: 0o700,
			});
		}
		const output = execFileSync("/bin/sh", ["-s"], { input: script, encoding: "utf8", env: { PATH: dir, HOME: dir } });
		const probe = parseProbe(output);
		expect(probe.linger).toBe(mode === "yes" || mode === "no" ? mode : "");
		expect(probe.systemd_user).toBe(mode === "yes" || mode === "no" ? "yes" : "");
		expect(output).not.toContain("ignored");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
