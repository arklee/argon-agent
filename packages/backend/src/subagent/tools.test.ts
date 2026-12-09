import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import type { SubagentManager } from "./manager.ts";
import { type CreateSubagentExtensionDeps, createAsyncSubagentExtension } from "./tools.ts";

type Tool = {
	name: string;
	parameters: unknown;
	execute: (
		id: string,
		params: Record<string, unknown>,
		signal: AbortSignal | undefined,
		update: undefined,
		ctx: ExtensionToolContext,
	) => Promise<{ content: { text: string }[]; details?: { subagentId: string } }>;
};
async function fixture(conflict = false) {
	const defs: Tool[] = [];
	let start!: (_event: object, ctx: unknown) => Promise<void>;
	const pi = {
		on: (_event: string, handler: typeof start) => {
			start = handler;
		},
		getAllTools: () => (conflict ? [{ name: "Agent" }] : []),
		registerTool: (tool: Tool) => defs.push(tool),
	} as unknown as ExtensionAPI;
	const manager = {
		start: vi.fn(() => ({
			record: { id: "abc123", handle: "explore" },
			settled: Promise.resolve({ status: "done", content: "full report", tokens: 5, durationMs: 2 }),
			backgrounded: new Promise(() => {}),
		})),
		result: vi.fn(),
		steer: vi.fn(),
		stop: vi.fn(),
	} as unknown as SubagentManager;
	const deps = {
		getSubagentSettings: () => ({ customize: false }),
		getParentSessionId: () => "parent",
		agentDir: "/tmp",
		confirmProjectAgents: async () => true,
	} as unknown as CreateSubagentExtensionDeps;
	const extension = createAsyncSubagentExtension(deps, () => manager);
	if (typeof extension === "function") extension(pi);
	else extension.factory(pi);
	await start({}, { cwd: "/tmp", isProjectTrusted: () => false });
	const ctx = {
		cwd: "/tmp",
		isProjectTrusted: () => false,
		sessionManager: { getBranch: () => [] },
	} as unknown as ExtensionToolContext;
	return { defs, manager, ctx };
}
it("registers flat schemas and returns launch details or foreground report", async () => {
	const f = await fixture();
	expect(f.defs.map((d) => d.name)).toEqual(["Agent", "get_subagent_result", "steer_subagent", "stop_subagent"]);
	expect(JSON.stringify(f.defs.map((d) => d.parameters))).not.toContain("anyOf");
	const tool = f.defs[0]!;
	const result = await tool.execute("call", { prompt: "inspect", description: "Inspect" }, undefined, undefined, f.ctx);
	expect(result.content[0]?.text).toContain("Launched explore (id abc123)");
	expect(result.details).toEqual({ subagentId: "abc123" });
	const foreground = await tool.execute(
		"call",
		{ prompt: "inspect", description: "Inspect", run_in_background: false },
		undefined,
		undefined,
		f.ctx,
	);
	expect(foreground.content[0]?.text).toContain("full report");
});
it("skips the whole tool set if another extension owns one name", async () => {
	expect((await fixture(true)).defs).toHaveLength(0);
});

it("returns launch text when a blocked foreground call is moved to the background", async () => {
	const f = await fixture();
	let release!: () => void;
	const backgrounded = new Promise<void>((resolve) => {
		release = resolve;
	});
	vi.mocked(f.manager.start).mockReturnValue({
		record: { id: "abc123", handle: "explore" } as never,
		settled: new Promise(() => {}),
		backgrounded,
	});
	const call = f.defs[0]!.execute(
		"call",
		{ prompt: "work", description: "Work", run_in_background: false },
		undefined,
		undefined,
		f.ctx,
	);
	await vi.waitFor(() => expect(f.manager.start).toHaveBeenCalled());
	release();
	expect((await call).content[0]?.text).toContain("Launched explore (id abc123)");
});
