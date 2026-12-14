import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { SessionRegistry } from "./registry.ts";
import { ArgonSettingsStore } from "./settings.ts";

vi.mock("./magpie-host.ts", () => ({
	MagpieHost: class {
		async start() {}
		async dispose() {}
	},
}));

it("pi discovers authoring skills, refreshes customization on reload, and honors built-in switches", async () => {
	const home = await mkdtemp(join(tmpdir(), "argon-authoring-pi-"));
	let registry: SessionRegistry | undefined;
	try {
		const settings = new ArgonSettingsStore(home);
		registry = await SessionRegistry.create({ agentDir: join(home, "agent"), argonHome: home, settings });
		const managed = await registry.create(home);
		const session = (managed as unknown as { session: AgentSession }).session;
		const skills = () => session.resourceLoader.getSkills().skills.map((skill) => skill.name);
		const description = (name: string) =>
			session.resourceLoader
				.getSkills()
				.skills.find((skill) => skill.name === name)!
				.description.replaceAll("&", "&amp;")
				.replaceAll("<", "&lt;")
				.replaceAll(">", "&gt;")
				.replaceAll('"', "&quot;")
				.replaceAll("'", "&apos;");
		expect(skills()).toEqual(expect.arrayContaining(["argon-extension", "argon-adapt-extension"]));
		const extensionDescription = description("argon-extension");
		const adaptingDescription = description("argon-adapt-extension");
		expect(session.systemPrompt).toContain(extensionDescription);
		expect(skills()).not.toContain("argon-subagent");
		await registry.setSubagentCustomize(true);
		await managed.refreshProjectTrust(true);
		expect(skills()).toContain("argon-subagent");
		const subagentDescription = description("argon-subagent");
		expect(session.systemPrompt).toContain(subagentDescription);
		await registry.setSubagentCustomize(false);
		await managed.refreshProjectTrust(true);
		expect(skills()).not.toContain("argon-subagent");
		expect(session.systemPrompt).not.toContain(subagentDescription);
		await registry.setSubagentCustomize(true);
		await managed.refreshProjectTrust(true);
		await registry.changeExtension("builtin:subagent-authoring", { enabled: false });
		expect(skills()).not.toContain("argon-subagent");
		expect(session.systemPrompt).not.toContain(subagentDescription);
		await registry.changeExtension("builtin:subagent-authoring", { enabled: true });
		expect(skills()).toContain("argon-subagent");
		await registry.changeExtension("builtin:subagent", { enabled: false });
		expect(skills()).not.toContain("argon-subagent");
		await registry.changeExtension("builtin:extension-authoring", { enabled: false });
		expect(skills()).not.toContain("argon-extension");
		expect(session.systemPrompt).not.toContain(extensionDescription);
		await registry.changeExtension("builtin:extension-adapting", { enabled: false });
		expect(skills()).not.toContain("argon-adapt-extension");
		expect(session.systemPrompt).not.toContain(adaptingDescription);
		expect(session.systemPrompt).toContain(description("argon-pet"));
		await registry.changeExtension("builtin:pet-authoring", { enabled: false });
		expect(skills()).not.toContain("argon-pet");
	} finally {
		await registry?.dispose();
		await rm(home, { recursive: true, force: true });
	}
});
