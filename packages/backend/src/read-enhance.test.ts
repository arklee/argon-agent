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
