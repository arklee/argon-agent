import { describe, expect, it } from "vitest";
import { createEditGuardState } from "./edit-guard.ts";

const TOOLS = ["read", "edit", "write", "bash"];

describe("createEditGuardState", () => {
	it("blocks editing an unread file and allows after read", () => {
		const guard = createEditGuardState();
		expect(guard.checkEditCall({ path: "src/a.ts" }, TOOLS).block).toBe(true);

		guard.recordToolResult("read", { path: "./src/a.ts" }, false);
		expect(guard.checkEditCall({ path: "src/a.ts" }, TOOLS).block).toBe(false);
	});

	it("allows editing after write, ignores failed reads, and respects reset", () => {
		const guard = createEditGuardState();
		guard.recordToolResult("read", { path: "src/b.ts" }, true);
		expect(guard.checkEditCall({ path: "src/b.ts" }, TOOLS).block).toBe(true);

		guard.recordToolResult("write", { path: "src/b.ts" }, false);
		expect(guard.checkEditCall({ path: "src/b.ts" }, TOOLS).block).toBe(false);

		guard.reset();
		expect(guard.checkEditCall({ path: "src/b.ts" }, TOOLS).block).toBe(true);
	});

	it("allows editing when read tool is not active", () => {
		const guard = createEditGuardState();
		expect(guard.checkEditCall({ path: "src/c.ts" }, ["edit", "bash"]).block).toBe(false);
	});
});
