import { expect, it } from "vitest";
import { isOpenaiFeaturesMode } from "../src/openai-features.ts";

it("accepts legacy OpenAI settings for compatibility", () => {
	for (const mode of ["on", "off", "openai"]) expect(isOpenaiFeaturesMode(mode)).toBe(true);
	expect(isOpenaiFeaturesMode("other")).toBe(false);
});
