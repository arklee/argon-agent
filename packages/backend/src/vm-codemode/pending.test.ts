import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { expect, it, onTestFinished, vi } from "vitest";
import { registerCodexVmDialect } from "./dialects/codex-vm.ts";
import { registerPtcDialect } from "./dialects/ptc.ts";
import { VmEngine } from "./engine.ts";
import { connecting, hasNamespaceTools, namespaceResolver } from "./pending.ts";

it.each([false, true])("includes optional connecting summaries (flat=%s)", (flat) => {
	const long = "a".repeat(249);
	const pi = {
		getPendingNamespaces: () => [
			{ namespace: { name: "mcp__my-server", description: "  Search\n\t our  docs  " } },
			{ namespace: { name: "mcp__long", description: `${long}more` } },
			{ namespace: { name: "mcp__plain" } },
			{ namespace: { name: "mcp__blank", description: " \n " } },
			{ namespace: { name: "other", description: "Not MCP" } },
		],
	} as unknown as ExtensionAPI;
	const line = (name: string) =>
		`\n- tools.mcp__${name}${flat ? "__<tool>" : ""} (connecting; calls wait for this server)`;
	expect(connecting(pi, flat)).toBe(
		`${line("my_server")}: Search our docs${line("long")}: ${long}…${line("plain")}${line("blank")}`,
	);
});

function setup(register = registerCodexVmDialect) {
	const engine = new VmEngine();
	onTestFinished(() => engine.dispose());
	const registerTool = vi.fn();
	const pending = new Map<string, Promise<void>>();
	const tools = [{ name: "read", description: "local" }];
	const registered = new Map<string, string>();
	function connect(name: string) {
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		pending.set(name, promise);
		const clear = () => {
			if (pending.get(name) === promise) pending.delete(name);
		};
		promise.then(clear, clear);
		return {
			resolve: (owner = name) => {
				registered.set(`${name}__ping`, owner);
				tools.push({ name: `${name}__ping`, description: "pong schema" });
				resolve();
			},
			reject,
		};
	}
	const pi = {
		registerTool,
		getAllTools: () => [...registered].map(([name, owner]) => ({ name, namespace: { name: owner } })),
		getPendingNamespaces: () => [...pending].map(([name, ready]) => ({ namespace: { name }, ready })),
	} as unknown as ExtensionAPI;
	register(pi, engine);
	const tool = registerTool.mock.calls[0]![0];
	expect(tool.reachesTools()).toEqual([]);
	const executeTool = vi.fn(async (name: string) => ({ result: { content: [{ type: "text", text: name }] } }));
	const updates: string[][] = [];
	const update = ({ details }: { details: { waitingNamespaces: string[] } }) => updates.push(details.waitingNamespaces);
	const run = async (code: string, options = {}, signal?: AbortSignal) =>
		JSON.stringify(await tool.execute("call", { code, ...options }, signal, update, { tools, executeTool }));
	return {
		run,
		tools,
		registered,
		prepare: () =>
			tool.prepareLoadout({
				declared: tools,
				callable: tools,
				getNamespace: () => undefined,
				getPromptGuidelines: () => [],
			}).descriptions.exec,
		updates,
		executeTool,
		connect,
		wait: registerTool.mock.calls[1]?.[0],
	};
}

it("folded pending namespace refreshes list, schema and call", async () => {
	const { run, connect, updates, executeTool } = setup();
	const slow = connect("mcp__slow");
	const result = run(
		'text(await tools.mcp__slow()); text(await tools.mcp__slow({tool:"ping"})); text(await tools.mcp__slow({tool:"ping",args:{}}))',
	);
	await vi.waitFor(() => expect(updates).toEqual([["mcp__slow"]]));
	slow.resolve();
	expect(await result).toContain("pong schema");
	expect(executeTool).toHaveBeenCalledTimes(1);
	expect(updates.at(-1)).toEqual([]);
});

for (const register of [registerCodexVmDialect, registerPtcDialect]) {
	const call = (server: string, tool = "ping") =>
		register === registerCodexVmDialect
			? `tools.mcp__${server}({tool:"${tool}",args:{}})`
			: `tools.mcp__${server}__${tool}({})`;
	it(`${register.name}: only waits for requested namespaces and checks current callable tools`, async () => {
		const { run, connect, updates, executeTool } = setup(register);
		const slow = connect("mcp__slow");
		const fast = connect("mcp__fast");
		const result = run(
			`await Promise.all([${call("slow")},${call("fast")},tools.read({})]); await ${call("slow", "hidden")}`,
		);
		await vi.waitFor(() => expect(updates.at(-1)).toEqual(["mcp__slow", "mcp__fast"]));
		fast.resolve();
		await vi.waitFor(() => expect(executeTool.mock.calls.map(([name]) => name)).toEqual(["read", "mcp__fast__ping"]));
		expect(updates.at(-1)).toEqual(["mcp__slow"]);
		slow.resolve();
		expect(await result).toContain("Unknown tool");
		expect(updates.at(-1)).toEqual([]);
		expect(executeTool).toHaveBeenCalledTimes(3);
		expect(await run(`await ${call("undeclared")}`)).toContain(
			register === registerCodexVmDialect ? "No MCP server matches tools.mcp__undeclared" : "not a function",
		);
		expect(executeTool).toHaveBeenCalledTimes(3);
	});
	it(`${register.name}: a matching prefix cannot claim a tool registered under another namespace`, async () => {
		const { run, connect, updates, executeTool } = setup(register);
		const slow = connect("mcp__slow");
		const result = run(`await ${call("slow")}`);
		await vi.waitFor(() => expect(updates).toEqual([["mcp__slow"]]));
		slow.resolve("mcp__other");
		expect(await result).toMatch(/Unknown tool|No callable tools/);
		expect(executeTool).not.toHaveBeenCalled();
	});
	it(`${register.name}: startup failure becomes a catchable guest error, not a host exception`, async () => {
		const { run, connect, updates, executeTool } = setup(register);
		const slow = connect("mcp__slow");
		const result = run(`try {await ${call("slow")}} catch(error) {text(error.message)}`);
		slow.reject(new Error("failed during boot"));
		expect(await result).toContain("failed during boot");
		expect(updates).toEqual([]);
		expect(executeTool).not.toHaveBeenCalled();
	});
	it(`${register.name}: preserves connection and nested permission errors`, async () => {
		const { run, connect, updates, executeTool } = setup(register);
		const slow = connect("mcp__slow");
		const result = run(`await ${call("slow")}`);
		await vi.waitFor(() => expect(updates.length).toBe(1));
		const retry = connect("mcp__slow");
		slow.reject(new Error("stale"));
		await Promise.resolve();
		await new Promise((resolve) => setImmediate(resolve));
		retry.reject(new Error("connection refused"));
		expect(await result).toContain("connection refused");
		expect(executeTool).not.toHaveBeenCalled();
		expect(updates.at(-1)).toEqual([]);
		connect("mcp__slow").resolve();
		await Promise.resolve();
		executeTool.mockRejectedValueOnce(new Error("subagent denied"));
		expect(await run(`await ${call("slow")}`)).toContain("subagent denied");
	});
}

it.each([false, true])(
	"dispatches calls queued after yield only under the next wait (terminate=%s)",
	async (terminate) => {
		const { run, tools, executeTool, connect, wait } = setup();
		const slow = connect("mcp__slow");
		const { details } = JSON.parse(
			await run('await tools.read({}); await tools.mcp__slow({tool:"ping",args:{}}); text(await tools.read({}))', {
				yield_time_ms: 300,
			}),
		);
		expect(details.status).toBe("yielded");
		expect(executeTool.mock.calls).toEqual([["read", {}, expect.anything()]]);
		slow.resolve();
		await new Promise((resolve) => setImmediate(resolve));
		expect(executeTool).toHaveBeenCalledTimes(1);
		const resumed = vi.fn(async (name: string) => ({ result: { content: [{ type: "text", text: name }] } }));
		const result = await wait.execute("w", { cell_id: details.cellId, terminate }, undefined, undefined, {
			tools,
			executeTool: resumed,
		});
		expect(result.details.status).toBe(terminate ? "failed" : "completed");
		expect(resumed.mock.calls.map(([name]) => name)).toEqual(terminate ? [] : ["mcp__slow__ping", "read"]);
		expect(executeTool).toHaveBeenCalledTimes(1);
	},
);

it("transfers waiting updates to wait and cancels after yield", async () => {
	const { run, connect, updates, executeTool, wait } = setup();
	const slow = connect("mcp__slow");
	const { details } = JSON.parse(await run('await tools.mcp__slow({tool:"ping",args:{}})', { yield_time_ms: 100 }));
	expect(details.status).toBe("yielded");
	const previous = updates.slice();
	const controller = new AbortController();
	const update = vi.fn();
	const result = wait.execute("wait", { cell_id: details.cellId }, controller.signal, update);
	await vi.waitFor(() =>
		expect(update).toHaveBeenCalledWith({ content: [], details: { waitingNamespaces: ["mcp__slow"] } }),
	);
	controller.abort();
	expect((await result).details.kind).toBe("abort");
	slow.resolve();
	await new Promise((resolve) => setImmediate(resolve));
	expect(update).toHaveBeenLastCalledWith({ content: [], details: { waitingNamespaces: [] } });
	expect(updates).toEqual(previous);
	expect(executeTool).not.toHaveBeenCalled();
});

it("shares a 60s connection deadline across concurrent calls", async () => {
	vi.useFakeTimers();
	try {
		const ready = new Promise<void>(() => {});
		const pi = { getPendingNamespaces: () => [{ namespace: { name: "mcp__slow" }, ready }] } as unknown as ExtensionAPI;
		const wait = namespaceResolver(pi, new Map(), () => false);
		const { signal } = new AbortController();
		const first = wait("mcp__slow", signal);
		expect(wait("mcp__slow", signal)).toBe(first);
		const check = expect(first).rejects.toThrow("Timed out waiting for mcp__slow");
		await vi.advanceTimersByTimeAsync(60000);
		await check;
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

it("PTC keeps dynamic calls behind a write barrier", async () => {
	const { run, connect, updates, executeTool } = setup(registerPtcDialect);
	const slow = connect("mcp__slow");
	const gate = Promise.withResolvers<void>();
	executeTool.mockImplementationOnce(async () => {
		await gate.promise;
		return { result: { content: [] } };
	});
	const result = run("await Promise.all([tools.mcp__slow__ping({}),tools.mcp__slow__ping({})])");
	await vi.waitFor(() => expect(updates).toEqual([["mcp__slow"]]));
	slow.resolve();
	await vi.waitFor(() => expect(executeTool).toHaveBeenCalledTimes(1));
	gate.resolve();
	expect(await result).toContain("completed");
	expect(executeTool).toHaveBeenCalledTimes(2);
	expect(updates).toEqual([["mcp__slow"], []]);
});

it("PTC deadline cancels pending calls without late execution", async () => {
	const { run, connect, updates, executeTool } = setup(registerPtcDialect);
	const slow = connect("mcp__slow");
	expect(await run("await tools.mcp__slow__ping({})", { timeout_ms: 1000 })).toContain("timed out");
	slow.resolve();
	await new Promise((resolve) => setImmediate(resolve));
	expect(updates).toEqual([["mcp__slow"], []]);
	expect(executeTool).not.toHaveBeenCalled();
});

it("joins callable tools to registered namespace metadata without granting access to hidden tools", () => {
	const name = "mcp__docs__v2__search";
	const pi = {
		getAllTools: () => [
			{ name, namespace: { name: "mcp__docs__v2" } },
			{ name: "mcp__docs__hidden", namespace: { name: "mcp__docs" } },
		],
	} as unknown as ExtensionAPI;
	expect(hasNamespaceTools(pi, [{ name }], "mcp__docs__v2")).toBe(true);
	expect(hasNamespaceTools(pi, [{ name }], "mcp__docs")).toBe(false);
	expect(hasNamespaceTools(pi, [{ name: "mcp__docs__legacy" }], "mcp__docs")).toBe(true);
});

it("keeps the exec prompt fixed while refreshing the cell catalog", async () => {
	const { run, connect, prepare, executeTool } = setup();
	const slow = connect("mcp__slow");
	const before = prepare();
	expect(await run('text(ALL_TOOLS.some(t=>t.name==="mcp__slow__ping"))')).toContain("false");
	slow.resolve();
	await Promise.resolve();
	expect(prepare()).toBe(before);
	expect(
		await run(
			'if(!ALL_TOOLS.every(t=>t.signature.startsWith(t.name+"("))) throw Error("missing signature"); text(ALL_TOOLS.find(t=>t.name==="mcp__slow__ping").signature)',
		),
	).toContain("mcp__slow__ping(args:");
	expect(executeTool).not.toHaveBeenCalled();
});

it.each([false, true])("reserves folded names before allocating normalized aliases (reverse=%s)", async (reverse) => {
	const { run, tools, registered, executeTool } = setup();
	registered.set("mcp__a__get_item__more", "mcp__a__get_item");
	const names = ["mcp__a__get-item", "mcp__a__get_item", "mcp__a__get_item__more"];
	const entries = names.map((name) => ({ name, description: name }));
	tools.push(...(reverse ? entries.reverse() : entries));
	expect(
		await run(
			"await tools.mcp__a__get_item_2({}); await tools.mcp__a__get_item_3({}); text(ALL_TOOLS.map(t=>t.signature))",
		),
	).toContain("mcp__a__get_item_3(args:");
	expect(executeTool.mock.calls.map(([name]) => name)).toEqual(names.slice(0, 2));
});
