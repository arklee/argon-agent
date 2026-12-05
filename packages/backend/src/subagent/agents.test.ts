import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	deleteUserAgent,
	discoverAgents,
	findAgent,
	isAgentDisabled,
	isBuiltinAgentName,
	parseAgentMarkdown,
	READ_ONLY_AGENT_TOOLS,
	saveUserAgent,
	serializeAgentMarkdown,
	toSubagentInfo,
} from "./agents.ts";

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
		const agents = await discoverAgents(root, {
			agentDir: join(root, "agent"),
			projectTrusted: false,
			customize: true,
		});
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

		const untrusted = await discoverAgents(cwd, { agentDir, projectTrusted: false, customize: true });
		expect(findAgent(untrusted, "explore").description).toBe("user explore");
		expect(() => findAgent(untrusted, "scout")).toThrow(/Unknown subagent/);

		const trusted = await discoverAgents(cwd, { agentDir, projectTrusted: true, customize: true });
		expect(findAgent(trusted, "scout").description).toBe("argon scout");
		expect(findAgent(trusted, "scout").source).toBe("project");
	});
});

describe("preset serialization and user preset management", () => {
	it("round-trips serialized markdown through parseAgentMarkdown", () => {
		const markdown = serializeAgentMarkdown({
			name: "code-reviewer",
			description: 'Reviews diffs: checks "security" & style (中文)',
			systemPrompt: "Line 1\n\nLine 2: be concise.",
			tools: ["read", "grep", "find"],
			deny: ["bash: rm *", "write"],
			model: "anthropic/claude-sonnet-4-5",
			thinking: "high",
			permissionMode: "ask",
			inheritContext: true,
			maxTurns: 15,
			extensions: false,
			mcp: false,
			skills: ["security"],
		});

		const parsed = parseAgentMarkdown(markdown, "/tmp/code-reviewer.md", "user");
		expect(parsed).toMatchObject({
			name: "code-reviewer",
			description: 'Reviews diffs: checks "security" & style (中文)',
			systemPrompt: "Line 1\n\nLine 2: be concise.",
			tools: ["read", "grep", "find"],
			deny: ["bash: rm *", "write"],
			model: "anthropic/claude-sonnet-4-5",
			thinking: "high",
			permissionMode: "ask",
			inheritContext: true,
			maxTurns: 15,
			extensions: false,
			mcp: false,
			skills: ["security"],
		});
		expect(parsed?.warnings).toBeUndefined();
	});

	it("creates, edits, renames, and deletes custom user presets", async () => {
		const root = await makeTempDir();
		const agentDir = join(root, "agent");

		const created = await saveUserAgent(agentDir, {
			name: "reviewer",
			description: "Reviews PRs",
			systemPrompt: "Review carefully.",
			tools: ["read", "grep"],
		});
		expect(created.source).toBe("user");
		expect(created.name).toBe("reviewer");

		// Duplicate creation fails
		await expect(saveUserAgent(agentDir, { name: "Reviewer", description: "dup", systemPrompt: "x" })).rejects.toThrow(
			/already exists/,
		);

		// Rename custom preset
		const renamed = await saveUserAgent(agentDir, {
			originalName: "reviewer",
			name: "security-reviewer",
			description: "Security specialist",
			systemPrompt: "Focus on security.",
			maxTurns: 20,
		});
		expect(renamed.name).toBe("security-reviewer");

		const agentsAfterRename = await discoverAgents(root, { agentDir, projectTrusted: false, customize: true });
		expect(agentsAfterRename.map((a) => a.name)).toContain("security-reviewer");
		expect(agentsAfterRename.map((a) => a.name)).not.toContain("reviewer");

		// Delete custom preset
		expect(await deleteUserAgent(agentDir, "security-reviewer")).toBe(true);
		const agentsAfterDelete = await discoverAgents(root, { agentDir, projectTrusted: false, customize: true });
		expect(agentsAfterDelete.map((a) => a.name)).toEqual(["general-purpose", "Explore", "Plan"]);
	});

	it("customizes built-in presets via user overrides and resets them cleanly", async () => {
		const root = await makeTempDir();
		const agentDir = join(root, "agent");

		// Built-in cannot be renamed
		await expect(
			saveUserAgent(agentDir, {
				originalName: "Explore",
				name: "ExploreV2",
				description: "nope",
				systemPrompt: "nope",
			}),
		).rejects.toThrow(/cannot be renamed/);

		// Customize built-in Explore
		const overridden = await saveUserAgent(agentDir, {
			originalName: "Explore",
			name: "explore",
			description: "Custom explorer",
			systemPrompt: "Custom prompt for Explore",
			tools: ["read", "grep"],
		});
		expect(overridden.name).toBe("Explore");
		expect(isBuiltinAgentName(overridden.name)).toBe(true);

		const agents = await discoverAgents(root, { agentDir, projectTrusted: false, customize: true });
		const explore = toSubagentInfo(findAgent(agents, "Explore"));
		expect(explore.builtin).toBe(true);
		expect(explore.source).toBe("user");
		expect(explore.description).toBe("Custom explorer");
		expect(explore.systemPrompt).toBe("Custom prompt for Explore");

		// Reset built-in override
		expect(await deleteUserAgent(agentDir, "Explore")).toBe(true);
		const restored = await discoverAgents(root, { agentDir, projectTrusted: false, customize: true });
		const restoredExplore = toSubagentInfo(findAgent(restored, "Explore"));
		expect(restoredExplore.source).toBe("builtin");
		expect(restoredExplore.builtin).toBe(true);
		expect(restoredExplore.tools).toEqual([...READ_ONLY_AGENT_TOOLS]);
	});

	it("tracks disabled agents case-insensitively and excludes them from available list on lookup error", async () => {
		const root = await makeTempDir();
		const agents = await discoverAgents(root, {
			agentDir: join(root, "agent"),
			projectTrusted: false,
			customize: true,
		});
		const disabled = ["explore"];
		expect(isAgentDisabled("Explore", disabled)).toBe(true);
		expect(isAgentDisabled("Plan", disabled)).toBe(false);
		expect(() => findAgent(agents, "missing", disabled)).toThrow(/general-purpose, Plan/);
	});
});
