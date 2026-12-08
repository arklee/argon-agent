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

it("normalizes paths and records successful patch destinations", () => {
	const guard = createEditGuardState();
	guard.recordToolResult("read", { path: "/repo/src/a.ts" }, false, "/repo");
	expect(guard.checkEditCall({ path: "src/a.ts" }, TOOLS, "/repo").block).toBe(false);
	guard.recordToolResult(
		"apply_patch",
		{ input: "*** Add File: b\n*** Update File: c\n*** Move to: d" },
		false,
		"/repo",
	);
	for (const path of ["b", "c", "d"]) expect(guard.checkEditCall({ path }, TOOLS, "/repo").block).toBe(false);
});

it("rebuilds successful reads and patches from the active branch", async () => {
	const { createEditGuardExtension } = await import("./edit-guard.ts");
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	createEditGuardExtension()({
		on: (name: string, handler: (...args: unknown[]) => unknown) => handlers.set(name, handler),
		getActiveTools: () => TOOLS,
	} as never);
	const ctx = {
		cwd: "/repo",
		sessionManager: {
			getBranch: () => [
				{
					type: "message",
					message: {
						role: "assistant",
						content: [
							{ type: "toolCall", id: "1", arguments: { path: "/repo/a" } },
							{ type: "toolCall", id: "2", arguments: { input: "*** Add File: b" } },
							{ type: "toolCall", id: "3", arguments: { path: "c" } },
						],
					},
				},
				{ type: "message", message: { role: "toolResult", toolCallId: "1", toolName: "read", isError: false } },
				{ type: "message", message: { role: "toolResult", toolCallId: "2", toolName: "apply_patch", isError: false } },
				{ type: "message", message: { role: "toolResult", toolCallId: "3", toolName: "read", isError: true } },
			],
		},
	};
	for (const event of ["session_start", "session_tree"]) {
		handlers.get(event)!({}, ctx);
		for (const path of ["a", "b"])
			expect(handlers.get("tool_call")!({ toolName: "edit", input: { path } }, ctx)).toBeUndefined();
		expect(handlers.get("tool_call")!({ toolName: "edit", input: { path: "c" } }, ctx)).toMatchObject({ block: true });
	}
});
