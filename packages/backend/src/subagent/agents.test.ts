import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverAgents, findAgent, parseAgentMarkdown, READ_ONLY_AGENT_TOOLS } from "./agents.ts";

const tempDirs: string[] = [];

async function makeTempDir() {
	const dir = await mkdtemp(join(tmpdir(), "argon-subagent-agents-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("parseAgentMarkdown", () => {
	it("parses frontmatter fields and body", () => {
		const content = [
			"---",
			"name: reviewer",
			"description: Code reviewer",
			"tools: [read, grep]",
			"model: anthropic/claude-sonnet-4-5",
			"thinking: high",
			"max_turns: 12",
			"inherit_context: true",
			"extensions: false",
			"mcp: false",
			"skills: [security]",
			"deny:",
			"  - bash: rm *",
			"---",
			"Review the diff carefully.",
		].join("\n");

		const parsed = parseAgentMarkdown(content, "/tmp/reviewer.md", "user");
		expect(parsed).toMatchObject({
			name: "reviewer",
			description: "Code reviewer",
			tools: ["read", "grep"],
			model: "anthropic/claude-sonnet-4-5",
			thinking: "high",
			maxTurns: 12,
			inheritContext: true,
			extensions: false,
			mcp: false,
			skills: ["security"],
			deny: ["bash: rm *"],
			systemPrompt: "Review the diff carefully.",
			source: "user",
			path: "/tmp/reviewer.md",
		});
		expect(parsed?.warnings).toBeUndefined();
	});

	it("records warnings for invalid thinking or deny without blocking load", () => {
		const content = ["---", "name: custom", "thinking: ultra", "deny: ['bad pattern with space']", "---", "Body"].join(
			"\n",
		);
		const parsed = parseAgentMarkdown(content);
		expect(parsed?.name).toBe("custom");
		expect(parsed?.thinking).toBeUndefined();
		expect(parsed?.warnings).toHaveLength(2);
	});
});

describe("discoverAgents", () => {
	it("includes built-in general-purpose, Explore, and Plan with case-insensitive lookup", async () => {
		const root = await makeTempDir();
		const agents = await discoverAgents(root, { agentDir: join(root, "agent"), projectTrusted: false });
		expect(agents.map((a) => a.name)).toEqual(["general-purpose", "Explore", "Plan"]);
		expect(findAgent(agents, "explore").tools).toEqual([...READ_ONLY_AGENT_TOOLS]);
		expect(findAgent(agents, "PLAN").tools).toEqual([...READ_ONLY_AGENT_TOOLS]);
		expect(findAgent(agents, "general-purpose").tools).toBeUndefined();
	});

	it("applies user and trusted project overrides, ignoring untrusted project agents", async () => {
		const root = await makeTempDir();
		const agentDir = join(root, "agent");
		const cwd = join(root, "repo");
		await mkdir(join(agentDir, "agents"), { recursive: true });
		await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
		await mkdir(join(cwd, ".argon", "agents"), { recursive: true });

		await writeFile(join(agentDir, "agents", "explore.md"), "---\nname: Explore\ndescription: user explore\n---\nUser");
		await writeFile(join(cwd, ".pi", "agents", "scout.md"), "---\nname: scout\ndescription: pi scout\n---\nPi");
		await writeFile(
			join(cwd, ".argon", "agents", "scout.md"),
			"---\nname: scout\ndescription: argon scout\n---\nArgon",
		);

		const untrusted = await discoverAgents(cwd, { agentDir, projectTrusted: false });
		expect(findAgent(untrusted, "explore").description).toBe("user explore");
		expect(() => findAgent(untrusted, "scout")).toThrow(/Unknown subagent/);

		const trusted = await discoverAgents(cwd, { agentDir, projectTrusted: true });
		expect(findAgent(trusted, "scout").description).toBe("argon scout");
		expect(findAgent(trusted, "scout").source).toBe("project");
	});
});
