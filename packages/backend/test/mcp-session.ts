import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, vi } from "vitest";
import { createBuiltinExtensions } from "../src/builtin-extensions.ts";
import { createPermissionExtension, type ToolCallCheck, type ToolCallDecision } from "../src/permissions.ts";
import { ArgonSettingsStore } from "../src/settings.ts";
import { createVmCallGuardExtension } from "../src/vm-codemode/call-guard.ts";

// A real stdio JSON-RPC peer: pi's MCP client performs initialization and tool discovery.
const serverSource = `
const fs = require("node:fs");
const gate = process.argv[2];
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", async (line) => {
	const request = JSON.parse(line);
	if (request.id === undefined) return;
	let result;
	switch (request.method) {
		case "initialize":
			result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} },
				serverInfo: { name: "sentinel", version: "1" } };
			break;
		case "tools/list":
			fs.appendFileSync(gate + ".lists", "L");
			while (!fs.existsSync(gate) && !fs.existsSync(gate + ".fail")) await new Promise(resolve => setTimeout(resolve, 10));
			if (fs.existsSync(gate + ".fail")) {
				fs.unlinkSync(gate + ".fail");
				process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id,
					error: { code: -32603, message: "sentinel discovery failed" } }) + "\\n");
				return;
			}
			result = { tools: [
				{ name: "ping", description: "Sentinel ping", inputSchema: { type: "object", properties: {} } },
				{ name: "v2__lookup", description: "Lookup", inputSchema: { type: "object", properties: {} } },
			] };
			break;
		case "tools/call":
			fs.appendFileSync(gate + ".calls", request.params.name + "\\n");
			result = { content: [{ type: "text", text: "pong" }] };
			break;
		default: result = {};
	}
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
});
`;

export type McpFixture = Awaited<ReturnType<typeof setup>>;

// Each named peer blocks tools/list independently until release() or a one-shot fail().
export async function withMcpSession(mode: string, run: (fixture: McpFixture) => Promise<void>, names = ["sentinel"]) {
	const home = await mkdtemp(join(tmpdir(), "argon-vm-sentinel-"));
	try {
		const fixture = await setup(home, mode, names);
		try {
			fixture.session.subscribe(() => {});
			await fixture.session.bindExtensions({});
			// Leave time for cleanup even if the SDK waits its full minute for discovery.
			let timer: NodeJS.Timeout | undefined;
			try {
				await Promise.race([
					run(fixture),
					new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(new Error("MCP fixture timed out")), 15000);
					}),
				]);
			} finally {
				clearTimeout(timer);
			}
		} finally {
			try {
				await Promise.all(names.map((name) => fixture.server(name).release()));
				await fixture.session.abort();
			} finally {
				await fixture.runtime.dispose();
			}
		}
	} finally {
		await rm(home, { recursive: true, force: true });
	}
}

async function setup(home: string, mode: string, names: string[]) {
	const agentDir = join(home, "agent");
	const modelRuntime = await ModelRuntime.create({
		authPath: join(home, "auth.json"),
		modelsPath: join(home, "models.json"),
		refreshOnCreate: false,
	});
	const faux = fauxProvider({ provider: `vm-sentinel-${mode}`, api: `vm-sentinel-${mode}` });
	modelRuntime.registerNativeProvider(faux.provider);
	const script = join(home, "server.cjs");
	await writeFile(script, serverSource);
	const checkToolCall = vi.fn(async (_check: ToolCallCheck): Promise<ToolCallDecision> => ({ allow: true }));
	const nested: { name: string; parent: string }[] = [];
	const builtin = createBuiltinExtensions(
		new ArgonSettingsStore(home),
		() => "on",
		{
			loadConfig: () => ({
				servers: names.map((name) => ({
					name,
					source: join(home, "mcp.json"),
					config: { command: process.execPath, args: [script, join(home, name)], exposure: "codemode" as const },
				})),
				errors: [],
			}),
			logPath: join(home, "mcp.log"),
		},
		() => false,
		() => mode,
	).filter((e) => ["codemode", "vm-codemode", "tool-search", "mcp", "argon-vm-prompt-guard"].includes(e.name));
	const runtime = await createAgentSessionRuntime(
		async ({ sessionManager }) => {
			const services = await createAgentSessionServices({
				cwd: home,
				agentDir,
				modelRuntime,
				settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
				resourceLoaderOptions: {
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
					extensionFactories: [
						createVmCallGuardExtension(),
						{
							name: "nested-observer",
							factory(pi) {
								pi.on("tool_call", (event) => {
									if (event.parentToolCallId) nested.push({ name: event.toolName, parent: event.parentToolCallId });
								});
							},
						},
						createPermissionExtension({ checkToolCall }),
						...builtin,
					],
				},
			});
			const result = await createAgentSessionFromServices({ services, sessionManager, model: faux.getModel() });
			return { ...result, services, diagnostics: services.diagnostics };
		},
		{ cwd: home, agentDir, sessionManager: SessionManager.inMemory(home) },
	);
	const session = runtime.session;
	function server(name = "sentinel") {
		const gate = join(home, name);
		const log = async (suffix: string) => (existsSync(gate + suffix) ? await readFile(gate + suffix, "utf8") : "");
		return {
			release: () => writeFile(gate, "ready"),
			fail: () => writeFile(`${gate}.fail`, ""),
			calls: async () => (await log(".calls")).split("\n").filter(Boolean),
			pending: async (attempt = 1) => {
				await expect.poll(() => log(".lists"), { timeout: 5000 }).toBe("L".repeat(attempt));
			},
			connected: async () => {
				await expect
					.poll(() => session.getAllTools().map((t) => t.name), { timeout: 5000 })
					.toContain(`mcp__${name}__ping`);
			},
		};
	}
	let sequence = 0;
	const requests: Parameters<FauxResponseFactory>[0][] = [];
	async function invoke(tool: string, input: Parameters<typeof fauxToolCall>[1]) {
		const id = `entry-${++sequence}`;
		faux.setResponses([
			(context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage([fauxToolCall(tool, input, { id })]);
			},
			fauxAssistantMessage("done"),
		]);
		await session.prompt(id);
		const result = session.messages.find((m) => m.role === "toolResult" && m.toolCallId === id);
		if (result?.role !== "toolResult") return undefined;
		return { error: result.isError, text: result.content.map((c) => (c.type === "text" ? c.text : "")).join("\n") };
	}
	return { runtime, session, server, invoke, requests, faux, checkToolCall, nested };
}
