import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { SessionRegistry } from "./registry.ts";
import { ArgonSettingsStore } from "./settings.ts";

vi.mock("./magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));
it("pi preserves explicitly activated default-inactive tools on re-registration and reload", async () => {
	const home = await mkdtemp(join(tmpdir(), "argon-feature-pi-"));
	let registry: SessionRegistry | undefined;
	try {
		const agentDir = join(home, "agent");
		await mkdir(join(agentDir, "extensions"), { recursive: true });
		await writeFile(
			join(agentDir, "extensions", "probe.ts"),
			`export default function(pi) {
 const tool = { name: "inactive_probe", label: "Probe", description: "Test registration", parameters: { type: "object", properties: {} }, exposure: "direct", defaultActive: false,
 async execute() { pi.registerTool(tool); return { content: [{ type: "text", text: "ok" }], details: {} }; } };
 pi.registerTool(tool);
 }`,
		);
		registry = await SessionRegistry.create({ agentDir, argonHome: home, settings: new ArgonSettingsStore(home) });
		const managed = await registry.create(home);
		const session = (managed as unknown as { session: AgentSession }).session;
		expect(session.getAllTools().map((tool) => tool.name)).toContain("inactive_probe");
		expect(session.getActiveToolNames()).not.toContain("inactive_probe");
		const probe = session.extensionRunner.getToolDefinition("inactive_probe")!;
		session.setActiveToolsByName([...session.getActiveToolNames(), "inactive_probe"]);
		await probe.execute("test", {}, undefined, undefined, {} as ExtensionToolContext);
		expect(session.getActiveToolNames()).toContain("inactive_probe");
		await managed.refreshProjectTrust(true);
		expect(session.getActiveToolNames()).toContain("inactive_probe");
		session.setActiveToolsByName(session.getActiveToolNames().filter((name) => name !== "inactive_probe"));
		await session.extensionRunner
			.getToolDefinition("inactive_probe")!
			.execute("test2", {}, undefined, undefined, {} as ExtensionToolContext);
		expect(session.getActiveToolNames()).not.toContain("inactive_probe");
	} finally {
		await registry?.dispose();
		await rm(home, { recursive: true, force: true });
	}
});
