import { convertResponsesTools } from "@earendil-works/pi-ai/api/openai-responses-shared";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { expect, it, vi } from "vitest";
import { registerCodexVmDialect } from "./dialects/codex-vm.ts";
import { VmEngine } from "./engine.ts";
import { parseExecInput } from "./exec-input.ts";

function setup() {
	const registerTool = vi.fn();
	const patch = {
		name: "apply_patch",
		description: "Edit",
		parameters: Type.Object({ input: Type.String() }),
		sourceInfo: { source: "builtin", path: "builtin:apply-patch" },
	};
	const shell = {
		name: "exec_command",
		description: "Run",
		parameters: Type.Object({ cmd: Type.String() }),
		outputSchema: Type.Object({ output: Type.String() }),
	};
	const tools = [patch, shell];
	const pi = { registerTool, getPendingNamespaces: () => [], getAllTools: () => tools } as unknown as ExtensionAPI;
	const engine = new VmEngine();
	registerCodexVmDialect(pi, engine);
	const exec = registerTool.mock.calls[0]![0];
	const description = () =>
		exec.prepareLoadout({ declared: [], callable: tools, getNamespace: () => undefined, getPromptGuidelines: () => [] })
			.descriptions.exec;
	const executeTool = vi.fn().mockResolvedValue({ result: { content: [{ type: "text", text: "ok" }] } });
	const run = (code: string) => exec.execute("id", { code }, undefined, undefined, { tools, executeTool });
	return { engine, exec, wait: registerTool.mock.calls[1]![0], description, patch, run, executeTool };
}

it("sends raw source only to grammar-capable Responses models", async () => {
	const { engine, exec, description } = setup();
	try {
		const tool = { ...exec, description: description() };
		expect(convertResponsesTools([tool], { supportsOpenAIGrammarTools: true })[0]).toMatchObject({
			type: "custom",
			format: { syntax: "lark", definition: expect.stringContaining("@exec:") },
		});
		expect(convertResponsesTools([tool], { supportsOpenAIGrammarTools: false })[0]).toMatchObject({
			type: "function",
			parameters: {
				required: ["code"],
				properties: {
					code: { type: "string" },
					yield_time_ms: { type: "integer", minimum: 0, maximum: 120_000 },
					max_output_tokens: { type: "integer", minimum: 0, maximum: 100_000 },
				},
			},
		});
		expect(tool.description).toContain("tools.exec_command({ cmd })");
		expect(tool.description).not.toContain("tools.read(");
		expect(tool.description).toContain("output: string");
	} finally {
		await engine.dispose();
	}
});

it.each([
	["exec", "yield_time_ms", 120_000],
	["exec", "max_output_tokens", 100_000],
	["wait", "yield_time_ms", 1_800_000],
	["wait", "max_tokens", 100_000],
] as const)("checks %s.%s budgets in schemas and direct calls", async (name, field, maximum) => {
	const { engine, exec, wait, run } = setup();
	try {
		const completed = { status: "completed" as const, output: [], bindings: [], outputTruncated: false, durationMs: 0 };
		const runSpy = vi.spyOn(engine, "run").mockResolvedValue(completed);
		const waitSpy = vi.spyOn(engine, "wait").mockResolvedValue(completed);
		const tool = name === "exec" ? exec : wait;
		expect(tool.description).toContain(String(maximum));
		for (const value of [-1, 0.5, maximum + 1, 0, maximum]) {
			const options = { [field]: value };
			const params = name === "exec" ? { code: "1", ...options } : { cell_id: "cell_1", ...options };
			const valid = value === 0 || value === maximum;
			expect(Value.Check(tool.parameters, params)).toBe(valid);
			const direct = tool.execute("id", params, undefined, undefined, { tools: [] });
			const raw = () => run(`// @exec: ${JSON.stringify(options)}\n1`);
			if (!valid) {
				await expect(direct).rejects.toThrow(field);
				if (name === "exec") await expect(raw()).rejects.toThrow(field);
				expect(runSpy).not.toHaveBeenCalled();
				expect(waitSpy).not.toHaveBeenCalled();
				continue;
			}
			await direct;
			if (name === "exec") await raw();
			const expected =
				field === "yield_time_ms"
					? { yieldTimeMs: name === "wait" && value === 0 ? 5_000 : value }
					: { maxOutputChars: value * 4 };
			if (name === "exec") {
				expect(runSpy.mock.calls.at(-2)?.[0]).toMatchObject(expected);
				expect(runSpy.mock.calls.at(-1)?.[0]).toMatchObject(expected);
			} else expect(waitSpy.mock.calls.at(-1)?.[1]).toMatchObject(expected);
		}
	} finally {
		await engine.dispose();
	}
});

it("accepts only a first-line directive with valid options", () => {
	const code = 'text("ok")';
	const input = { code, max_output_tokens: 2000, yield_time_ms: 0 };
	expect(parseExecInput(input)).toEqual(input);
	expect(parseExecInput({ code: `  // @exec: {"yield_time_ms":0,"max_output_tokens":2000}\r\n${code}` })).toEqual(
		input,
	);
	const later = { code: `${code}\n// @exec: bad` };
	expect(parseExecInput(later)).toEqual(later);
	for (const line of [
		"bad",
		"[]",
		"null",
		'{"timeout_ms":2}',
		'{"max_output_tokens":-1}',
		'{"yield_time_ms":1.2}',
		'{"yield_time_ms":"1"}',
	])
		expect(() => parseExecInput({ code: `// @exec: ${line}\n${code}` })).toThrow(/@exec/);
	expect(() => parseExecInput({ code: "// @exec: {}" })).toThrow(/JavaScript/);
	expect(() => parseExecInput({ code: '// @exec: {"yield_time_ms":0}\n1', yield_time_ms: 1 })).toThrow(/duplicate/);
});

it("adapts string patches before pi dispatch only for the current built-in", async () => {
	const { engine, description, patch, run, executeTool } = setup();
	const input = `*** Begin Patch\n*** Add File: x\n+\`hello\` \${world} \\n\n*** End Patch`;
	try {
		expect(description()).toContain("apply_patch(args: string |");
		const result = await run(
			`// @exec: {"max_output_tokens":300,"yield_time_ms":10000}\nconst p=${JSON.stringify(input)}; await Promise.all([tools.apply_patch(p),tools.apply_patch({input:p})]); text(ALL_TOOLS[0].description); text('x'.repeat(2000))`,
		);
		expect(result.content[0].text).toContain("apply_patch(args: string |");
		expect(result.details.outputTruncated).toBe(true);
		expect(executeTool.mock.calls.map((c) => c[1])).toEqual([{ input }, { input }]);
		for (const sourceInfo of [
			{ source: "builtin", path: "builtin:other" },
			{ source: "extension", path: "builtin:apply-patch" },
		]) {
			patch.sourceInfo = sourceInfo;
			expect(description()).not.toContain("apply_patch(args: string |");
			await run(`await tools.apply_patch(${JSON.stringify(input)})`);
			expect(executeTool.mock.calls.at(-1)?.[1]).toBe(input);
		}
	} finally {
		await engine.dispose();
	}
});
