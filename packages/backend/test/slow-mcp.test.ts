import { expect, it } from "vitest";
import { type McpFixture as Fixture, withMcpSession } from "./mcp-session.ts";

const ping = "mcp__sentinel__ping";
const call = "return await tools.mcp__sentinel__ping({})";

function native(
	run: (
		fixture: Fixture & { script: (code: string) => ReturnType<Fixture["invoke"]>; waiting: () => Promise<void> },
	) => Promise<void>,
) {
	return withMcpSession("codemode", async (fixture) => {
		const { session, server, invoke } = fixture;
		session.setActiveToolsByName(["codemode", "read"]);
		await server().pending();
		let running = false;
		session.subscribe((event) => {
			if (event.type === "tool_execution_update" && event.toolName === "codemode") {
				const details = event.partialResult.details as { calls?: { name: string; status: string }[] };
				if (details?.calls?.some((c) => c.name === ping && c.status === "running")) running = true;
			}
		});
		const waiting = async () => {
			await expect.poll(() => running, { timeout: 5000 }).toBe(true);
			running = false;
		};
		await run({ ...fixture, script: (code) => invoke("codemode", { code }), waiting });
	});
}

it(
	"runs unrelated scripts before tools/list and checks a deferred call exactly once",
	() =>
		native(async ({ script, server, requests, waiting, checkToolCall, nested }) => {
			expect(await script("return 41 + 1")).toEqual({ error: false, text: expect.stringMatching(/\n42$/) });
			const system = JSON.stringify(requests[0]?.messages.filter((m) => m.role === "system"));
			expect(system).toMatch(/mcp__sentinel.{0,80}connecting/i);
			const result = script(call);
			await waiting();
			const checks = () => checkToolCall.mock.calls.filter(([c]) => c.toolName === ping);
			expect(checks()).toHaveLength(0);
			await server().release();
			expect(await result).toEqual({ error: false, text: expect.stringContaining("pong") });
			expect(checks()).toHaveLength(1);
			expect(nested).toEqual([{ name: ping, parent: "entry-2" }]);
			expect(await server().calls()).toEqual(["ping"]);
		}),
	20000,
);

it(
	"searches across namespaces immediately but waits for a targeted api lookup",
	() =>
		native(async ({ script, server, checkToolCall }) => {
			const search = 'api({query:"read"})';
			const found = await script(`return await ${search}`);
			expect(found?.text).toContain("mcp__sentinel");
			const result = script(`
const targeted=api("mcp__sentinel");
const first=await Promise.race([targeted.then(()=>"early"),${search}.then(()=>"search")]);
await tools.read({path:"server.cjs"});
return [first,await targeted];`);
			// The local read marks the point where one query has already resolved.
			await expect
				.poll(() => checkToolCall.mock.calls.some(([c]) => c.toolName === "read"), { timeout: 5000 })
				.toBe(true);
			await server().release();
			const output = await result;
			expect(output?.text).toContain("search");
			expect(output?.text).not.toContain("early");
			expect(output?.text).toContain("mcp__sentinel__ping");
		}),
	20000,
);

it(
	"reports discovery failure and waits for a new connection",
	() =>
		native(async ({ script, server, session, waiting }) => {
			const failed = script(call);
			await waiting();
			await server().fail();
			expect((await failed)?.text).toContain("sentinel discovery failed");
			const reconnect = session.prompt("/mcp reconnect sentinel");
			await server().pending(2);
			await server().release();
			await reconnect;
			await server().connected();
			expect((await script(call))?.text).toContain("pong");
			expect(await server().calls()).toEqual(["ping"]);
		}),
	20000,
);

it(
	"aborts the waiting script without calling the tool after discovery",
	() =>
		native(async ({ session, server, waiting, script }) => {
			const pending = script(call);
			await waiting();
			await session.abort();
			await pending;
			await server().release();
			await server().connected();
			expect(await server().calls()).toEqual([]);
		}),
	20000,
);
