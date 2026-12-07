import { describe, expect, it } from "vitest";
import { createFileLinkPromptExtension, FILE_LINK_PROMPT } from "./file-link-prompt.ts";

describe("createFileLinkPromptExtension", () => {
	it("writes FILE_LINK_PROMPT to systemPromptOptions.sections.file_links without forcing systemPrompt", () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const pi = {
			on(event: string, fn: (...args: unknown[]) => unknown) {
				handlers.set(event, fn);
			},
		};

		const ext = createFileLinkPromptExtension();
		if (typeof ext === "function") ext(pi as never);
		else ext.factory(pi as never);

		const sections: Record<string, string> = {};
		const result = handlers.get("before_agent_start")?.({
			systemPrompt: "BASE_PROMPT",
			systemPromptOptions: { sections },
		});
		expect(result).toBeUndefined();
		expect(sections.file_links).toBe(FILE_LINK_PROMPT);
	});
	it("appends FILE_LINK_PROMPT to a forced system prompt", () => {
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		const pi = {
			on(event: string, fn: (...args: unknown[]) => unknown) {
				handlers.set(event, fn);
			},
		};

		const ext = createFileLinkPromptExtension();
		if (typeof ext === "function") ext(pi as never);
		else ext.factory(pi as never);

		const sections: Record<string, string> = {};
		const result = handlers.get("before_agent_start")?.({
			systemPrompt: "FORCED",
			systemPromptOptions: { sections, forceSystemPrompt: "FORCED" },
		}) as { systemPrompt?: string } | undefined;
		expect(result?.systemPrompt).toBe(`FORCED\n\n${FILE_LINK_PROMPT}`);
		expect(sections.file_links).toBeUndefined();
	});
});
