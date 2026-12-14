import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

// pi reads process defaults even when a registry has its own agentDir.
const home = mkdtempSync(join(tmpdir(), "argon-vitest-"));
process.env.ARGON_HOME = home;
process.env.PI_CODING_AGENT_DIR = join(home, "agent");
process.env.PI_CODING_AGENT_SESSION_DIR = join(home, "agent", "sessions");
afterAll(() => rmSync(home, { recursive: true, force: true }));
