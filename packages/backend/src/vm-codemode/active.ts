import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { BUILTIN_CODEMODE_ENTRIES } from "../codemode-registry.ts";

/** Match the same built-in source and path checks used by the tool permission policy. */
export function activeVmEntryTools(pi: Pick<ExtensionAPI, "getActiveTools" | "getAllTools">): string[] {
	const active = new Set(pi.getActiveTools());
	const tools = pi.getAllTools();
	return BUILTIN_CODEMODE_ENTRIES.filter(
		(entry) =>
			entry.builtinPath === "builtin:vm-codemode" &&
			active.has(entry.toolName) &&
			tools.some(
				(tool) =>
					tool.name === entry.toolName &&
					tool.sourceInfo.source === "builtin" &&
					tool.sourceInfo.path === entry.builtinPath,
			),
	).map((entry) => entry.toolName);
}

/** Whether `name` is one of Argon's own VM entry tools (exec / wait / run_code), not a same-named extension tool. */
export function isVmEntryTool(tools: ReturnType<ExtensionAPI["getAllTools"]>, name: string): boolean {
	return BUILTIN_CODEMODE_ENTRIES.some(
		(entry) =>
			entry.builtinPath === "builtin:vm-codemode" &&
			entry.toolName === name &&
			tools.some(
				(tool) =>
					tool.name === name && tool.sourceInfo.source === "builtin" && tool.sourceInfo.path === entry.builtinPath,
			),
	);
}
