import { describe, expect, it } from "vitest";
import { createFileLinkPromptExtension, FILE_LINK_PROMPT } from "./file-link-prompt.ts";

describe("createFileLinkPromptExtension", () => {
	it("appends FILE_LINK_PROMPT to existing systemPrompt on before_agent_start", () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const pi = {
			on(event: string, fn: (...args: unknown[]) => unknown) {
				handlers.set(event, fn);
			},
		};

		const ext = createFileLinkPromptExtension();
		if (typeof ext === "function") ext(pi as never);
		else ext.factory(pi as never);

		const result = handlers.get("before_agent_start")?.({ systemPrompt: "BASE_PROMPT" }) as
			| { systemPrompt?: string }
			| undefined;
		expect(result?.systemPrompt).toBe(`BASE_PROMPT\n\n${FILE_LINK_PROMPT}`);
	});

	it("returns FILE_LINK_PROMPT directly when systemPrompt is empty", () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const pi = {
			on(event: string, fn: (...args: unknown[]) => unknown) {
				handlers.set(event, fn);
			},
		};

		const ext = createFileLinkPromptExtension();
		if (typeof ext === "function") ext(pi as never);
		else ext.factory(pi as never);

		const result = handlers.get("before_agent_start")?.({ systemPrompt: "" }) as { systemPrompt?: string } | undefined;
		expect(result?.systemPrompt).toBe(FILE_LINK_PROMPT);
	});
});
