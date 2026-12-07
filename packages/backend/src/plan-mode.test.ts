import { describe, expect, it, vi } from "vitest";
import { createPlanModeExtension, isReadOnlyPlanCommand, PLAN_MODE_ENTRY, type PlanModeState } from "./plan-mode.ts";

function harness(initialActive = false) {
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const emitted: { event: string; payload: unknown }[] = [];
	const appended: { customType: string; data: unknown }[] = [];
	let proposeTool: { execute: (id: string, params: unknown) => Promise<{ content: { text: string }[] }> } | undefined;
	let serveHandle: ((method: string, params?: unknown) => Promise<unknown>) | undefined;

	const promptCurrent = vi.fn(async () => {});
	const startFreshWithPlan = vi.fn(async () => ({ sessionId: "fresh-session-1" }));

	const pi = {
		on(event: string, fn: (...args: unknown[]) => unknown) {
			handlers.set(event, fn);
		},
		events: {
			on() {},
			emit(event: string, payload: unknown) {
				emitted.push({ event, payload });
				if (event === "argon:ui:serve") {
					serveHandle = (payload as { handle: (m: string, p?: unknown) => Promise<unknown> }).handle;
				}
			},
		},
		appendEntry(customType: string, data: unknown) {
			appended.push({ customType, data });
		},
		registerCommand() {},
		registerTool(def: typeof proposeTool) {
			proposeTool = def;
		},
	};

	const ext = createPlanModeExtension(() => ({ promptCurrent, startFreshWithPlan }));
	if (typeof ext === "function") ext(pi as never);
	else ext.factory(pi as never);
	const entries = initialActive ? [{ type: "custom", customType: PLAN_MODE_ENTRY, data: { active: true } }] : [];
	handlers.get("session_start")?.({}, { sessionManager: { getBranch: () => entries, getEntries: () => entries } });

	return {
		callTool: (toolName: string, input: unknown) =>
			handlers.get("tool_call")?.({ toolName, input }) as { block?: boolean } | undefined,
		beforeAgentStart: (systemPrompt = "BASE", forceSystemPrompt?: string) => {
			const sections: Record<string, string> = {};
			const result = handlers.get("before_agent_start")?.({
				systemPrompt,
				systemPromptOptions: { sections, forceSystemPrompt },
			}) as { systemPrompt?: string } | undefined;
			return { result, sections };
		},
		propose: (title: string, plan: string) => proposeTool!.execute("p1", { title, plan }),
		callUi: (method: string, params?: unknown) => serveHandle!(method, params),
		promptCurrent,
		startFreshWithPlan,
		emitted,
	};
}

describe("isReadOnlyPlanCommand", () => {
	it("allows safe read-only inspection commands and blocks mutations", () => {
		expect(isReadOnlyPlanCommand("git status")).toBe(true);
		expect(isReadOnlyPlanCommand("git diff --stat | head -n 20")).toBe(true);
		expect(isReadOnlyPlanCommand("rg -n foo src/ && ls -la")).toBe(true);
		expect(isReadOnlyPlanCommand("rm -rf tmp")).toBe(false);
		expect(isReadOnlyPlanCommand("echo hi > out.txt")).toBe(false);
		expect(isReadOnlyPlanCommand("git commit -m test")).toBe(false);
		expect(isReadOnlyPlanCommand("find . -delete")).toBe(false);
	});
});

describe("builtin:plan-mode", () => {
	it("blocks mutating tools and non-readonly shell commands while active", async () => {
		const h = harness(true);
		const normalPrompt = h.beforeAgentStart();
		expect(normalPrompt.result).toBeUndefined();
		expect(normalPrompt.sections.plan_mode).toContain("Plan Mode");
		const forcedPrompt = h.beforeAgentStart("FORCED", "FORCED");
		expect(forcedPrompt.result?.systemPrompt).toContain("Plan Mode");
		expect(h.callTool("edit", { path: "a.ts" })?.block).toBe(true);
		expect(h.callTool("write", { path: "a.ts" })?.block).toBe(true);
		expect(h.callTool("apply_patch", { input: "..." })?.block).toBe(true);
		expect(h.callTool("update_plan", { plan: [] })?.block).toBe(true);
		expect(h.callTool("bash", { command: "npm install foo" })?.block).toBe(true);
		expect(h.callTool("bash", { command: "git status" })).toBeUndefined();
		expect(h.callTool("read", { path: "a.ts" })).toBeUndefined();
	});

	it("supports propose_plan and dual-mode approval (current vs clear)", async () => {
		const h = harness(true);
		await h.propose("Auth Refactor", "1. Update middleware\n2. Add tests");
		const stateEvent = h.emitted.filter((e) => e.event === "argon:ui:state").at(-1)?.payload as {
			state: PlanModeState;
		};
		expect(stateEvent.state.proposedPlan?.title).toBe("Auth Refactor");

		await h.callUi("approve", { mode: "current" });
		expect(h.promptCurrent).toHaveBeenCalledTimes(1);
		expect(h.callTool("edit", { path: "a.ts" })).toBeUndefined();

		await h.callUi("setActive", { active: true });
		await h.propose("Second Plan", "Do X");
		const res = await h.callUi("approve", { mode: "clear", note: "Keep it small" });
		expect(res).toEqual({ sessionId: "fresh-session-1" });
		expect(h.startFreshWithPlan).toHaveBeenCalledTimes(1);
	});
});
