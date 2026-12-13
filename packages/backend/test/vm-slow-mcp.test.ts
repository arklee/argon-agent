import { expect, it } from "vitest";
import { subagentBoundaryViolation } from "../src/subagent/policy.ts";
import { vmWaitingNamespaces } from "../src/translate.ts";
import { type McpFixture, withMcpSession } from "./mcp-session.ts";

for (const mode of ["codex_vm", "ptc"] as const) {
	const codex = mode === "codex_vm";
	const entry = codex ? "exec" : "run_code";
	const ping = (name: string) => (codex ? `tools.mcp__${name}({tool:"ping",args:{}})` : `tools.mcp__${name}__ping({})`);
	const print = codex ? "text" : "inspect";

	function vm(
		run: (
			fixture: McpFixture & {
				script: (code: string) => ReturnType<McpFixture["invoke"]>;
				waits: string[][];
			},
		) => Promise<void>,
		names = ["slow"],
	) {
		return withMcpSession(
			mode,
			async (fixture) => {
				const { session, server, invoke } = fixture;
				session.setActiveToolsByName(codex ? ["exec", "wait", "read"] : ["run_code", "read"]);
				await Promise.all(names.map((name) => server(name).pending()));
				const waits: string[][] = [];
				session.subscribe((event) => {
					if (event.type !== "tool_execution_update") return;
					const names = vmWaitingNamespaces(event.toolName, event.partialResult);
					if (names) waits.push(names);
				});
				await run({
					...fixture,
					waits,
					script: (code) => invoke(entry, codex ? { code } : { code, description: "Probe" }),
				});
			},
			names,
		);
	}

	it(
		`${entry}: runs unrelated work and reports only the namespaces the script actually waits for`,
		() =>
			vm(
				async ({ script, requests, server, waits, nested, checkToolCall }) => {
					expect((await script(`${print}(41 + 1)`))?.text).toContain("42");
					const system = JSON.stringify(requests[0]?.messages.filter((m) => m.role === "system"));
					// Listed like a connected server, so finishing the connection leaves the prompt unchanged.
					if (codex) expect(system).toMatch(/- mcp__slow(?!.{0,80}connecting)/i);
					else expect(system).toMatch(/mcp__slow.{0,80}connecting/i);
					expect(system).not.toMatch(/<codemode>|<mcp_servers>/);
					expect(waits).toEqual([]);
					const result = script(`${print}(await Promise.all([${ping("slow")},${ping("fast")}]))`);
					await expect.poll(() => waits.at(-1)?.slice().sort(), { timeout: 5000 }).toEqual(["mcp__fast", "mcp__slow"]);
					await server("fast").release();
					await expect.poll(() => server("fast").calls(), { timeout: 5000 }).toEqual(["ping"]);
					expect(waits.at(-1)).toEqual(["mcp__slow"]);
					expect(await server("slow").calls()).toEqual([]);
					await server("slow").release();
					expect(await result).toMatchObject({ error: false, text: expect.stringContaining("pong") });
					expect(waits.at(-1)).toEqual([]);
					expect(await server("slow").calls()).toEqual(["ping"]);
					expect(nested).toEqual(["fast", "slow"].map((name) => ({ name: `mcp__${name}__ping`, parent: "entry-2" })));
					expect(checkToolCall.mock.calls.filter(([check]) => check.toolName.startsWith("mcp__"))).toHaveLength(2);
					if (codex) {
						const flat = await script(
							`const hit=(await tools.tool_search({query:"slow ping",limit:1})).tools[0]; text(hit.signature); text(await tools[hit.name]({}))`,
						);
						expect(flat?.text).toContain("mcp__slow__ping(args:");
						expect(flat?.text).toContain("pong");
						expect(nested.at(-1)).toEqual({ name: "mcp__slow__ping", parent: "entry-3" });
						expect(nested).toHaveLength(3);
						expect(checkToolCall.mock.calls.filter(([check]) => check.toolName.startsWith("mcp__"))).toHaveLength(3);
						const typo = await script("text(await tools.mcp__slwo__ping({}))");
						expect(typo?.text).toMatch(/No MCP server matches tools\.mcp__slwo__ping\. Connected servers: .*mcp__slow/);
						expect(typo?.text).toContain("tools.tool_search");
						const wrongTool = await script("text(await tools.mcp__slow__pong({}))");
						expect(wrongTool?.text).toContain('Unknown tool "pong" on MCP server "mcp__slow". Call tools.mcp__slow()');
						expect(nested).toHaveLength(3);
					}
				},
				["fast", "slow", "unrelated"],
			),
		20000,
	);

	it(
		`${entry}: keeps docs and docs__v2 separate during and after discovery`,
		() =>
			vm(
				async ({ script, waits, server }) => {
					const result = script(`${print}(await ${ping("docs__v2")})`);
					await expect.poll(() => waits.at(-1), { timeout: 5000 }).toEqual(["mcp__docs__v2"]);
					await server("docs__v2").release();
					expect((await result)?.text).toContain("pong");
					expect(waits.at(-1)).toEqual([]);
					await server("docs").release();
					await server("docs").connected();
					if (codex) {
						const list = await script("text((await tools.mcp__docs()).tools.map(t => t.name))");
						expect(list?.text).toContain("v2__lookup");
						expect(list?.text).not.toContain("v2__ping");
					}
					expect((await script(`${print}(await ${ping("docs__v2")})`))?.text).toContain("pong");
					expect(await server("docs__v2").calls()).toEqual(["ping", "ping"]);
					expect(await server("docs").calls()).toEqual([]);
				},
				["docs", "docs__v2"],
			),
		20000,
	);

	if (!codex) {
		it.each([
			["docs__v2", "docs", "ping"],
			["docs", "docs__v2", "v2__lookup"],
		] as const)(
			"PTC: a registered %s tool does not wait for %s",
			(ready, slow, tool) =>
				vm(
					async ({ script, waits, server }) => {
						await server(ready).release();
						await server(ready).connected();
						const result = script(`inspect(await tools.mcp__${ready}__${tool}({}))`);
						// Release the unrelated server only after the first observable effect.
						await expect
							.poll(async () => waits.length > 0 || (await server(ready).calls()).length > 0, { timeout: 5000 })
							.toBe(true);
						await server(slow).fail();
						expect((await result)?.text).toContain("pong");
						expect(waits).toEqual([]);
						expect(await server(ready).calls()).toEqual([tool]);
					},
					["docs", "docs__v2"],
				),
			20000,
		);
	}

	it(
		`${entry}: applies subagent restrictions to the resolved tool before it reaches the server`,
		() =>
			vm(async ({ script, waits, server, checkToolCall }) => {
				checkToolCall.mockImplementation(async ({ toolName, input }) => {
					const reason = subagentBoundaryViolation({ allowedTools: ["read"], deny: [] }, toolName, input);
					return reason ? { allow: false, reason } : { allow: true };
				});
				const result = script(`await ${ping("slow")}`);
				await expect.poll(() => waits.at(-1), { timeout: 5000 }).toEqual(["mcp__slow"]);
				await server("slow").release();
				expect((await result)?.text).toContain("not in allowed tools");
				expect(await server("slow").calls()).toEqual([]);
			}),
		20000,
	);

	it(
		`${entry}: surfaces failed discovery without trying a nested call`,
		() =>
			vm(async ({ script, waits, server, nested }) => {
				const result = script(`await ${ping("slow")}`);
				await expect.poll(() => waits.at(-1), { timeout: 5000 }).toEqual(["mcp__slow"]);
				await server("slow").fail();
				expect((await result)?.text).toContain("sentinel discovery failed");
				expect(nested).toEqual([]);
			}),
		20000,
	);

	it(
		`${entry}: aborting a pending call prevents execution after discovery`,
		() =>
			vm(async ({ script, waits, server, session, nested }) => {
				const result = script(`await ${ping("slow")}`);
				await expect.poll(() => waits.at(-1), { timeout: 5000 }).toEqual(["mcp__slow"]);
				await session.abort();
				await result;
				await server("slow").release();
				await server("slow").connected();
				expect(nested).toEqual([]);
				expect(await server("slow").calls()).toEqual([]);
			}),
		20000,
	);
}
