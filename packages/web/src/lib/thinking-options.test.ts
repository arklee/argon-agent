import { type ModelInfo, THINKING_LEVELS } from "@argon/shared";
import { expect, it } from "vitest";
import { thinkingOptions } from "./thinking-options";

const model = { provider: "openai", id: "astra", name: "Astra", reasoning: true };
const catalog: ModelInfo[] = [
	{ ...model, thinkingLevels: ["low", "medium", "high", "xhigh", "max"] },
	{ ...model, provider: "openai-codex", thinkingLevels: ["minimal", "low", "medium", "high", "xhigh", "max"] },
];

it("matches a fixed override or agent file by provider and id", () => {
	expect(thinkingOptions(catalog, model, "max").levels).toEqual(catalog[0]?.thinkingLevels);
	expect(thinkingOptions(catalog, "openai-codex/astra", "minimal").levels).toEqual(catalog[1]?.thinkingLevels);
});

it("keeps generic choices for global defaults, inherited models and unknown capabilities", () => {
	expect(thinkingOptions(catalog, model, "off", true)).toEqual({ levels: THINKING_LEVELS, unsupported: "off" });
	for (const spec of [undefined, "astra", "missing/astra", model]) {
		expect(thinkingOptions([model], spec, "max")).toEqual({ levels: THINKING_LEVELS, unsupported: undefined });
	}
});

it("keeps an unsupported selection visible after refresh and restores it when supported", () => {
	const sparse = ["low", "medium", "xhigh"];
	expect(thinkingOptions([{ ...model, thinkingLevels: sparse }], model, "max")).toEqual({
		levels: ["max", ...sparse],
		unsupported: "max",
	});
	expect(thinkingOptions([{ ...model, reasoning: false, thinkingLevels: ["off"] }], model, undefined).levels).toEqual([
		"off",
	]);
	expect(thinkingOptions(catalog, model, "max").unsupported).toBeUndefined();
});
