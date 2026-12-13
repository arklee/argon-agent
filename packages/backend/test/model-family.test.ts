import { expect, it } from "vitest";
import { activeToolNames } from "../src/model-family.ts";

for (const choice of ["auto", "edit", "apply_patch"] as const)
	for (const openai of [true, false])
		for (const patchRegistered of [true, false]) {
			it(`enforces exclusive editing: ${choice}, scope=${openai}, patch=${patchRegistered}`, () => {
				const registered = ["read", "edit", "write", ...(patchRegistered ? ["apply_patch"] : [])];
				const editTool = choice === "auto" ? (openai ? "apply_patch" : "edit") : choice;
				const active = activeToolNames(registered, {
					codemode: false,
					editTool,
					registered,
					include: ["edit", "apply_patch"],
					exclude: ["write"],
				});
				expect(active.includes("apply_patch")).toBe(editTool === "apply_patch" && patchRegistered);
				expect(active.includes("edit")).toBe(!active.includes("apply_patch"));
				expect(active.includes("write")).toBe(!active.includes("apply_patch"));
			});
		}
it("falls back from edit to patch when only patch is registered", () => {
	expect(activeToolNames([], { codemode: false, editTool: "edit", registered: ["apply_patch"] })).toEqual([
		"apply_patch",
	]);
});

it("none removes editing and shells even when explicitly included or required", () => {
	const registered = ["read", "edit", "write", "apply_patch", "bash", "powershell", "exec_command", "write_stdin"];
	expect(
		activeToolNames(registered, {
			codemode: false,
			editTool: "none",
			shellTool: "none",
			registered,
			include: registered,
			requiredTools: registered,
		}),
	).toEqual(["read"]);
});

it("drops exec_command and write_stdin when shellTool is omitted or unknown", () => {
	const registered = ["read", "edit", "write", "bash", "exec_command", "write_stdin"];
	for (const shellTool of [undefined, "unknown_shell"]) {
		expect(
			activeToolNames(["read", "bash", "exec_command", "write_stdin"], {
				codemode: false,
				shellTool,
				registered,
				include: ["exec_command"],
			}),
		).toEqual(["read", "bash"]);
	}
});
