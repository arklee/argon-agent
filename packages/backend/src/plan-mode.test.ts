import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InteractionResponse } from "@argon/shared";
import { afterEach, expect, it, vi } from "vitest";
import { createPlanModeExtension, type PlanModeHost } from "./plan-mode.ts";

const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function harness(response: InteractionResponse = { plan: "implement" }, fork = false) {
	const dir = await mkdtemp(join(tmpdir(), "argon-plan-"));
	dirs.push(dir);
	const state = { active: true, planPath: join(dir, "plan.md") };
	const host: PlanModeHost = {
		state: () => state,
		isStreaming: () => false,
		setActive: vi.fn((active) => {
			state.active = active;
		}),
		sync: vi.fn(),
		installSender: vi.fn(),
		approve: vi.fn(async () => response),
		startFresh: vi.fn(async () => {}),
	};
	let tool: { execute(id: string, params: { title?: string }): Promise<{ content: { text: string }[] }> } | undefined;
	const pi = {
		on() {},
		registerCommand() {},
		registerTool(value: typeof tool) {
			tool = value;
		},
	};
	const extension = createPlanModeExtension(() => host, fork);
	if (typeof extension === "function") extension(pi as never);
	else extension.factory(pi as never);
	return { host, state, execute: () => tool!.execute("call", { title: "Title" }) };
}

it("requires active Plan Mode and a nonempty file", async () => {
	const h = await harness();
	h.state.active = false;
	await expect(h.execute()).rejects.toThrow("Not in Plan Mode.");
	h.state.active = true;
	await expect(h.execute()).rejects.toThrow(h.state.planPath);
	await writeFile(h.state.planPath, "   ");
	await expect(h.execute()).rejects.toThrow(h.state.planPath);
});

it.each([
	[{ plan: "implement" }, false, "approved"],
	[{ plan: "implement_fresh" }, false, "new session"],
	[{ plan: "revise", feedback: "more tests" }, true, "more tests"],
	[{ cancelled: true }, true, "Stay in Plan Mode"],
] as const)("handles approval %o", async (response, active, expected) => {
	const h = await harness(response);
	await writeFile(h.state.planPath, "A complete plan");
	const result = await h.execute();
	expect(result.content[0]?.text).toContain(expected);
	expect(h.state.active).toBe(active);
	expect(h.host.approve).toHaveBeenCalledWith("call", "A complete plan", h.state.planPath, "Title", undefined);
	if ("plan" in response && response.plan === "implement_fresh")
		expect(h.host.startFresh).toHaveBeenCalledWith("A complete plan", h.state.planPath, "Title");
});

it("denies fork calls", async () => {
	const h = await harness(undefined, true);
	await expect(h.execute()).rejects.toThrow("Subagents cannot exit");
});
