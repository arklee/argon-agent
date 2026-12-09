import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describeToolCall } from "../tool-display.ts";
import { projectHistory } from "../translate.ts";

export interface SubagentFileChange {
	path: string;
	added: number;
	removed: number;
}

export interface SubagentCommandRecord {
	command: string;
	isError: boolean;
}

export interface SubagentRunSummary {
	changedFiles: SubagentFileChange[];
	commands: SubagentCommandRecord[];
	toolCalls?: { tool: string; summary?: string }[];
	failedCommands: number;
	durationMs: number;
}

function countDiffLines(diff: string): { added: number; removed: number } {
	let added = 0;
	let removed = 0;
	for (const line of diff.split("\n")) {
		if (line.startsWith("+") && !line.startsWith("+++")) added++;
		else if (line.startsWith("-") && !line.startsWith("---")) removed++;
	}
	return { added, removed };
}

/** Derive objective facts (file changes, commands, failures, duration) from a subagent session branch. */
export function summarizeSubagentRun(entries: readonly SessionEntry[], durationMs: number): SubagentRunSummary {
	const empty: SubagentRunSummary = { changedFiles: [], commands: [], failedCommands: 0, durationMs };
	try {
		const projected = projectHistory([...entries]);
		const resultById = new Map(projected.toolResults.map((r) => [r.toolCallId, r]));
		const files = new Map<string, SubagentFileChange>();
		const commands: SubagentCommandRecord[] = [];
		const toolCalls: { tool: string; summary?: string }[] = [];

		for (const item of projected.items) {
			if (item.kind !== "assistant") continue;
			for (const block of item.blocks) {
				if (block.type !== "toolCall") continue;
				const result = resultById.get(block.toolCallId);
				toolCalls.push({ tool: block.name, summary: describeToolCall(block.name, block.args).summary });
				if (block.name === "bash" || block.name === "powershell") {
					const cmd = (block.args as { command?: unknown } | undefined)?.command;
					if (typeof cmd === "string" && cmd.trim()) {
						commands.push({ command: cmd.trim(), isError: Boolean(result?.isError) });
					}
				}
				if (result && !result.isError && result.diffs) {
					for (const fileDiff of result.diffs) {
						const counts = countDiffLines(fileDiff.diff);
						const prev = files.get(fileDiff.path);
						files.set(fileDiff.path, {
							path: fileDiff.path,
							added: (prev?.added ?? 0) + counts.added,
							removed: (prev?.removed ?? 0) + counts.removed,
						});
					}
				}
			}
		}

		return {
			changedFiles: [...files.values()],
			commands,
			toolCalls,
			failedCommands: commands.filter((c) => c.isError).length,
			durationMs,
		};
	} catch {
		return empty;
	}
}
