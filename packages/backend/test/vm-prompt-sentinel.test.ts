import { type FauxResponseFactory, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { withMcpSession } from "./mcp-session.ts";

it.each(["codex_vm", "ptc", "codemode"])(
	"guards real SDK requests in %s with connected MCP",
	(mode) =>
		withMcpSession(mode, async ({ session, server, faux, checkToolCall }) => {
			await server().release();
			await server().connected();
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
					const description = declarations.find((tool) => tool.name === entries[0])?.description;
					if (mode === "codex_vm") expect(description).toContain("tools.mcp__<server>__<tool>");
					expect(description).toContain("sentinel");
				}
			}
		}),
	20_000,
);
