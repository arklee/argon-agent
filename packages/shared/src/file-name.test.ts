import { describe, expect, it } from "vitest";
import { isValidFileName } from "./file-name.ts";

describe("project entry names", () => {
	it.each(["", " ", ".", "..", ".git", ".GIT", "parent/file", "nul\0byte"])(
		"rejects unsafe or empty names on both platforms: %j",
		(name) => {
			expect(isValidFileName(name, false)).toBe(false);
			expect(isValidFileName(name, true)).toBe(false);
		},
	);

	it.each(["con", "NUL.txt", "COM1", "LPT².log", "name.", "name ", "a:b", "a\\b", "a?b", "a\nb"])(
		"validates using the backend's Windows rules: %j",
		(name) => {
			expect(isValidFileName(name, true)).toBe(false);
			expect(isValidFileName(name, false)).toBe(true);
		},
	);

	it.each(["示例.txt", ".env", "file name.ts", "console.log", "COM10.txt"])("accepts %j", (name) => {
		expect(isValidFileName(name, false)).toBe(true);
		expect(isValidFileName(name, true)).toBe(true);
	});
});
