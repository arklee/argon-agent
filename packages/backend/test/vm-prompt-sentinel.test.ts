import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseFactory, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { createBuiltinExtensions } from "../src/builtin-extensions.ts";
import { createPermissionExtension } from "../src/permissions.ts";
import { ArgonSettingsStore } from "../src/settings.ts";
import { createVmCallGuardExtension } from "../src/vm-codemode/call-guard.ts";

// A real stdio JSON-RPC peer: pi's MCP client performs initialization and tool discovery.
const serverSource = `
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
	const request = JSON.parse(line);
	if (request.id === undefined) return;
	let result;
	switch (request.method) {
		case "initialize":
			result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} },
				serverInfo: { name: "sentinel", version: "1" } };
			break;
		case "tools/list":
			result = { tools: [{ name: "ping", description: "Sentinel ping", inputSchema: { type: "object", properties: {} } }] };
			break;
		case "tools/call":
			result = { content: [{ type: "text", text: "pong" }] };
			break;
		default: result = {};
	}
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\\n");
});
`;

it.each(["codex_vm", "ptc", "codemode"])(
	"guards real SDK requests in %s with connected MCP",
	async (mode) => {
		const home = await mkdtemp(join(tmpdir(), "argon-vm-sentinel-"));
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
		const checkToolCall = vi.fn(async () => ({ allow: true as const }));
		const builtin = createBuiltinExtensions(
			new ArgonSettingsStore(home),
			() => "on",
			{
				loadConfig: () => ({
					servers: [
						{
							name: "sentinel",
							source: join(home, "mcp.json"),
							config: { command: process.execPath, args: [script], exposure: "codemode" },
						},
					],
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
		try {
			const session = runtime.session;
			session.subscribe(() => {});
			await session.bindExtensions({});
			await expect.poll(() => session.getAllTools().map((tool) => tool.name)).toContain("mcp__sentinel__ping");
			const entries = mode === "codex_vm" ? ["exec", "wait"] : mode === "ptc" ? ["run_code"] : ["codemode"];
			session.setActiveToolsByName([...entries, "read"]);
			if (mode !== "codemode") {
				for (const toolName of ["codemode", "tool_search", "write"]) {
					const result = await session.extensionRunner!.emitToolCall({
						type: "tool_call",
						toolName,
						toolCallId: "blocked",
						input: {},
					});
					expect(result?.block).toBe(true);
				}
				expect(checkToolCall).not.toHaveBeenCalled();
				await session.extensionRunner!.emitToolCall({
					type: "tool_call",
					toolName: "write",
					toolCallId: "nested",
					input: {},
					parentToolCallId: "entry",
				});
				expect(checkToolCall).toHaveBeenCalledOnce();
			}
			const requests: Parameters<FauxResponseFactory>[0][] = [];
			const respond: FauxResponseFactory = (context) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("done");
			};
			faux.setResponses([respond, respond]);
			await session.prompt("First sentinel prompt");
			expect(session.getActiveToolNames()).toContain("codemode");
			await session.prompt("Second sentinel prompt");
			expect(session.getActiveToolNames()).toContain("codemode");
			expect(requests).toHaveLength(2);
			for (const request of requests) {
				const system = request.messages.filter((m) => m.role === "system");
				const text = JSON.stringify(system);
				if (mode === "codemode") {
					expect(text).toContain("<codemode>");
					expect(text).toMatch(/\bapi\s*\(/);
				} else {
					expect(text).not.toContain("<codemode>");
					expect(text).not.toContain("<mcp_servers>");
					expect(text).not.toMatch(/\bapi\s*\(/);
					const declarations = system.flatMap((m) => m.toolsAdded ?? []);
					expect(declarations.map((tool) => tool.name).sort()).toEqual([...entries].sort());
					expect(declarations.find((tool) => tool.name === entries[0])?.description).toContain("sentinel");
				}
			}
		} finally {
			await runtime.dispose();
			await rm(home, { recursive: true, force: true });
		}
	},
	20_000,
);
