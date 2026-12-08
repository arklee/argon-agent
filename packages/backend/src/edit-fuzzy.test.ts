import { describe, expect, it } from "vitest";
import { fuzzyRealignEdit } from "./edit-fuzzy.ts";

describe("fuzzyRealignEdit", () => {
	it("returns undefined when exact match already exists", () => {
		expect(fuzzyRealignEdit("function a() {\n\treturn 1;\n}\n", "\treturn 1;", "\treturn 2;")).toBeUndefined();
	});

	it("matches tab-indented file when model sends spaces and re-indents newText", () => {
		const content = "function a() {\n\tif (ok) {\n\t\treturn 1;\n\t}\n}\n";
		const oldText = "  if (ok) {\n    return 1;\n  }";
		const newText = "  if (ok) {\n    return 2;\n  }";
		const res = fuzzyRealignEdit(content, oldText, newText);
		expect(res).toEqual({
			oldText: "\tif (ok) {\n\t\treturn 1;\n\t}",
			newText: "\tif (ok) {\n\t\treturn 2;\n\t}",
		});
	});

	it("matches 4-space indented file when model sends 2-space indent", () => {
		const content = "def foo():\n    x = 1\n    return x\n";
		const res = fuzzyRealignEdit(content, "  x = 1\n  return x", "  x = 2\n  return x");
		expect(res).toEqual({
			oldText: "    x = 1\n    return x",
			newText: "    x = 2\n    return x",
		});
	});

	it("returns undefined on ambiguous or missing matches", () => {
		const dup = "if (a) {\n\treturn 1;\n}\nif (a) {\n\treturn 1;\n}\n";
		expect(fuzzyRealignEdit(dup, "if (a) {\n  return 1;\n}", "if (a) {\n  return 2;\n}")).toBeUndefined();
		expect(fuzzyRealignEdit("const x = 1;\n", "const y = 2;", "const y = 3;")).toBeUndefined();
	});
});

it("maps nested indentation safely", () => {
	expect(fuzzyRealignEdit("    if a:\n        y()", "  if a:\n    y()", "  if a:\n    z()")?.newText).toBe(
		"    if a:\n        z()",
	);
	expect(fuzzyRealignEdit("\tif a:\n\t\ty()", "    if a:\n        y()", "    if a:\n        z()")?.newText).toBe(
		"\tif a:\n\t\tz()",
	);
	expect(
		fuzzyRealignEdit("    a\n        b\n            c", "  a\n    b\n      c", "  a\n    b\n      d\n        e")
			?.newText,
	).toBe("    a\n        b\n            d\n                e");
	expect(fuzzyRealignEdit("    a\n        b", "  a\n  b", "  c")).toBeUndefined();
	expect(fuzzyRealignEdit("    a\n        b", "  a\n    b", "   c")).toBeUndefined();
});
