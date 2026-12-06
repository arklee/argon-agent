import { expect, it } from "vitest";
import { mergeWindowPreferences, parseTrayHostOutput, parseWindowPreferences } from "../src/linux-window.ts";

it("parses and merges window preferences safely", () => {
	expect(parseWindowPreferences("broken")).toEqual({});
	expect(parseWindowPreferences('{"systemTitleBar":false,"keepInBackground":"yes"}')).toEqual({
		systemTitleBar: false,
	});
	expect(mergeWindowPreferences({ systemTitleBar: false, keepInBackground: true }, { keepInBackground: null })).toEqual(
		{ systemTitleBar: false },
	);
	expect(mergeWindowPreferences({}, { systemTitleBar: true, keepInBackground: false })).toEqual({
		systemTitleBar: true,
		keepInBackground: false,
	});
});
it("recognizes both D-Bus boolean reply formats", () => {
	expect(parseTrayHostOutput("(<true>,)\n")).toBe(true);
	expect(parseTrayHostOutput("method return\n   variant       boolean true\n")).toBe(true);
	expect(parseTrayHostOutput("(<false>,)\n")).toBe(false);
	expect(parseTrayHostOutput("error true")).toBe(false);
});
