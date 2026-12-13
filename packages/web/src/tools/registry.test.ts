import type { ToolCallState } from "@argon/shared";
import { describe, expect, it } from "vitest";
import { childToolsOf, displayFor } from "./registry";

it("previews streaming exec_command and view_image arguments", () => {
	expect(displayFor("exec_command", undefined, undefined, '{"cmd":"pwd')).toMatchObject({
		kind: "shell",
		command: "pwd",
		summary: "pwd",
	});
	expect(displayFor("exec_command", { cmd: "pwd\nls" }, undefined)).toMatchObject({ summary: "pwd" });
	expect(displayFor("view_image", { path: "pic.png" }, undefined)).toMatchObject({
		kind: "file_read",
		path: "pic.png",
	});
});

describe("childToolsOf", () => {
	const child = (id: string, parent = "root"): ToolCallState => ({
		toolCallId: `${parent}/${id}`,
		parentToolCallId: parent,
		name: "read",
		args: {},
		status: "done",
	});

	it("indexes a tools snapshot once, keeping numeric order and nesting", () => {
		let scans = 0;
		const tools = new Proxy(
			{ "root/10": child("10"), "root/2": child("2"), "root/2/1": child("1", "root/2") },
			{
				ownKeys(target) {
					scans++;
					return Reflect.ownKeys(target);
				},
			},
		);
		expect(childToolsOf(tools, "root")).toEqual([tools["root/2"], tools["root/10"]]);
		expect(childToolsOf(tools, "root/2")).toEqual([tools["root/2/1"]]);
		expect(childToolsOf(tools, "root/10")).toEqual([]);
		expect(scans).toBe(1);
	});

	it("picks up new and updated calls without changing older snapshots", () => {
		const tools = { "root/1": child("1") };
		const updated = { ...tools["root/1"], status: "error" as const };
		const next = { "root/1": updated, "root/2": child("2") };
		expect(childToolsOf(tools, "root")).toEqual([tools["root/1"]]);
		expect(childToolsOf(next, "root")).toEqual([updated, next["root/2"]]);
		expect(childToolsOf(tools, "root")).toEqual([tools["root/1"]]);
	});
});
