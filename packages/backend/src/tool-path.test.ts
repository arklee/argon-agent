import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveToolPath } from "./tool-path.ts";

it("resolves pi paths including @, home, URLs and Unicode spaces", () => {
	expect(resolveToolPath("@src/a", "/repo")).toBe("/repo/src/a");
	expect(resolveToolPath("~/a", "/repo")).toBe(join(homedir(), "a"));
	expect(resolveToolPath("file:///repo/a", "/elsewhere")).toBe("/repo/a");
	expect(resolveToolPath("a\u00a0b", "/repo")).toBe("/repo/a b");
});
