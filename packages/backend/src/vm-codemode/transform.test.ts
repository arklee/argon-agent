import { describe, expect, it } from "vitest";
import { transformCell } from "./transform.ts";

describe("transformCell", () => {
	it("strips erasable TypeScript syntax and rejects non-erasable enum", () => {
		const ok = transformCell("interface Item { id: number }\nconst x: number = 42;\nreturn x;", {
			stripTypes: true,
			stateMode: "stateless",
			allowTopLevelReturn: true,
			existingBindings: [],
		});
		expect(ok.ok).toBe(true);
		if (ok.ok) {
			expect(ok.code).toContain("const x");
			expect(ok.code).not.toContain("interface Item");
		}

		const bad = transformCell("enum Color { Red, Blue }", {
			stripTypes: true,
			stateMode: "stateless",
			allowTopLevelReturn: false,
			existingBindings: [],
		});
		expect(bad.ok).toBe(false);
	});

	it("rejects top-level return when allowTopLevelReturn is false", () => {
		const res = transformCell("return 1;", {
			stripTypes: false,
			stateMode: "scoped-repl",
			allowTopLevelReturn: false,
			existingBindings: [],
		});
		expect(res.ok).toBe(false);
	});

	it("collects declarations including destructuring, functions, classes, and nested vars in scoped-repl", () => {
		const res = transformCell(
			[
				"const { a, b: renamed } = { a: 1, b: 2 };",
				"let [first, ...rest] = [10, 20, 30];",
				"function greet() { return 'hi'; }",
				"class Box {}",
				"if (true) { var hoisted = 99; }",
			].join("\n"),
			{
				stripTypes: false,
				stateMode: "scoped-repl",
				allowTopLevelReturn: false,
				existingBindings: ["prevVar"],
			},
		);
		expect(res.ok).toBe(true);
		if (res.ok) {
			const names = res.declared.map((d) => d.name);
			expect(names).toEqual(["a", "renamed", "first", "rest", "greet", "Box", "hoisted"]);
			expect(res.code).toContain('let prevVar = __state["prevVar"];');
			expect(res.code).toContain('__publish("a", "const", a)');
			expect(res.code).toContain('__publish("greet", "function", greet)');
			expect(res.code).toContain('__publish("Box", "class", Box)');
			expect(res.code).toContain('__publish("prevVar", "mutated", prevVar)');
		}
	});
});
