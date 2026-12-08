import { describe, expect, it } from "vitest";
import { addLineNumbers } from "./read-enhance.ts";

describe("addLineNumbers", () => {
	it("numbers lines starting from 1 by default and respects offset", () => {
		expect(addLineNumbers("alpha\nbeta")).toBe("1| alpha\n2| beta");
		expect(addLineNumbers("alpha\nbeta", 10)).toBe("10| alpha\n11| beta");
	});

	it("preserves trailing pi notice unnumbered", () => {
		const input = "line a\nline b\n\n[Showing lines 1-2 of 100. Use offset=3 to continue.]";
		expect(addLineNumbers(input, 1)).toBe(
			"1| line a\n2| line b\n\n[Showing lines 1-2 of 100. Use offset=3 to continue.]",
		);
	});

	it("handles empty text safely", () => {
		expect(addLineNumbers("")).toBe("");
	});
});

it("preserves pi notices and oversized-line errors", () => {
	for (const notice of [
		"[5 more lines in file. Use offset=3 to continue.]",
		"[Showing lines 1-2 of 10 (50KB limit). Use offset=3 to continue.]",
	])
		expect(addLineNumbers(`a\nb\n\n${notice}`)).toBe(`1| a\n2| b\n\n${notice}`);
	const error = "[Line 1 is 60KB, exceeds 50KB limit. Use bash: head]";
	expect(addLineNumbers(error)).toBe(error);
});

it("strips copied prefixes only for missing old text and skips images", async () => {
	const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { createReadEnhanceExtension } = await import("./read-enhance.ts");
	const dir = await mkdtemp(join(tmpdir(), "read-enhance-"));
	try {
		await writeFile(join(dir, "a"), "hello\nworld\n1| literal");
		const handlers = new Map<string, (...args: unknown[]) => unknown>();
		createReadEnhanceExtension()({
			on: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
		} as never);
		const edits = [
			{ oldText: "1| hello\n2| world", newText: "1| hi\n2| world" },
			{ oldText: "1| literal", newText: "new" },
		];
		await handlers.get("tool_call")!({ toolName: "edit", input: { path: "a", edits } }, { cwd: dir });
		expect(edits).toEqual([
			{ oldText: "hello\nworld", newText: "hi\nworld" },
			{ oldText: "1| literal", newText: "new" },
		]);
		expect(
			handlers.get("tool_result")!({
				toolName: "read",
				isError: false,
				content: [{ type: "text", text: "Read image file" }, { type: "image" }],
			}),
		).toBeUndefined();
		const options = { sections: {} as Record<string, string>, forceSystemPrompt: undefined as string | undefined };
		handlers.get("before_agent_start")!({ systemPromptOptions: options });
		expect(options.sections.read_line_numbers).toContain("not part of the file");
		options.forceSystemPrompt = "forced";
		expect(
			(handlers.get("before_agent_start")!({ systemPromptOptions: options }) as { systemPrompt: string }).systemPrompt,
		).toContain("forced\n\nRead output");
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
