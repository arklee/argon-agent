import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { createPermissionExtension, isEscalatedBash } from "../src/permissions.ts";

it("routes both direct and nested tool calls through checkToolCall without bypass", async () => {
	const host = {
		checkToolCall: vi.fn(async (check) =>
			check.toolName === "read" ? { allow: true as const } : { allow: false as const, reason: "denied" },
		),
	};
	let handler!: (event: ToolCallEvent, ctx: ExtensionContext) => unknown;
	const pi = {
		on(_name: string, callback: typeof handler) {
			handler = callback;
		},
	} as unknown as ExtensionAPI;
	const extension = createPermissionExtension(host);
	await (typeof extension === "function" ? extension : extension.factory)(pi);
	const ctx = {} as ExtensionContext;

	for (const parentToolCallId of [undefined, "vm"]) {
		const call = {
			type: "tool_call",
			toolName: "exec_command",
			toolCallId: "exec",
			parentToolCallId,
			input: { cmd: "git push", sandbox_permissions: "require_escalated" },
		} as ToolCallEvent;
		expect(isEscalatedBash(call)).toBe(true);
		expect(await handler(call, ctx)).toEqual({ block: true, reason: "denied" });
		expect(host.checkToolCall).toHaveBeenLastCalledWith(
			expect.objectContaining({ toolName: "exec_command", input: call.input }),
		);
	}

	const nestedRead = {
		type: "tool_call",
		toolName: "read",
		toolCallId: "child-read",
		parentToolCallId: "parent",
		input: { path: "README.md" },
	} as ToolCallEvent;
	expect(await handler(nestedRead, ctx)).toBeUndefined();
	expect(host.checkToolCall).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "child-read" }));

	const nestedWrite = {
		type: "tool_call",
		toolName: "write",
		toolCallId: "child-write",
		parentToolCallId: "parent",
		input: { path: "out.txt", content: "hi" },
	} as ToolCallEvent;
	expect(await handler(nestedWrite, ctx)).toEqual({ block: true, reason: "denied" });
	expect(host.checkToolCall).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "child-write" }));

	const nestedBash = {
		type: "tool_call",
		toolName: "bash",
		toolCallId: "child-bash",
		parentToolCallId: "parent",
		input: { command: "make" },
	} as ToolCallEvent;
	expect(await handler(nestedBash, ctx)).toEqual({ block: true, reason: "denied" });
	expect(host.checkToolCall).toHaveBeenCalledWith(expect.objectContaining({ toolCallId: "child-bash" }));
});
