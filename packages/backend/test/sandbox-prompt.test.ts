import type { PermissionMode } from "@argon/shared";
import { describe, expect, it } from "vitest";
import { createSandboxExtension } from "../src/sandbox.ts";

type Handler = (event: unknown) => unknown;

function setup(mode: PermissionMode) {
	const handlers = new Map<string, Handler>();
	const pi = {
		on: (event: string, fn: Handler) => handlers.set(event, fn),
		registerTool: () => {},
	};
	const ext = createSandboxExtension({
		mode: () => mode,
		session: () => {
			throw new Error("not used");
		},
		settings: {} as never,
		cwd: process.cwd(),
	});
	if (typeof ext === "function") ext(pi as never);
	else ext.factory(pi as never);
	const handler = handlers.get("before_agent_start");
	if (!handler) throw new Error("before_agent_start not registered");
	return handler;
}

function makeEvent(options: { sections?: Record<string, string>; forceSystemPrompt?: string } = {}) {
	return {
		type: "before_agent_start",
		prompt: "hi",
		systemPrompt: "RENDERED",
		systemPromptOptions: { sections: { ...options.sections }, forceSystemPrompt: options.forceSystemPrompt },
	};
}

describe("sandbox prompt note", () => {
	it.each([
		["read-only", "Sandbox mode: read-only"],
		["workspace-write", "Sandbox mode: workspace-write"],
	] as const)("writes a sandbox section in %s mode without forcing the prompt", (mode, prefix) => {
		const event = makeEvent();
		expect(setup(mode)(event)).toBeUndefined();
		expect(event.systemPromptOptions.sections.sandbox).toMatch(new RegExp(`^${prefix}`));
		expect(event.systemPromptOptions.forceSystemPrompt).toBeUndefined();
	});

	it("removes the section in full-access mode", () => {
		const event = makeEvent({ sections: { sandbox: "stale", other: "kept" } });
		expect(setup("full-access")(event)).toBeUndefined();
		expect(event.systemPromptOptions.sections).toEqual({ other: "kept" });
	});

	it("appends to a prompt another extension forced", () => {
		const event = makeEvent({ forceSystemPrompt: "FORCED" });
		const result = setup("read-only")(event) as { systemPrompt: string };
		expect(result.systemPrompt).toMatch(/^FORCED\n\nSandbox mode: read-only/);
		expect(event.systemPromptOptions.sections.sandbox).toBeUndefined();
	});
});
