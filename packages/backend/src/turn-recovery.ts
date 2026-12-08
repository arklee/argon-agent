import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { loopRedirect, ToolCallLoopGuard } from "./tool-call-loop-guard.ts";
import { resolveToolPath } from "./tool-path.ts";

export function createFailureLoopTracker(threshold = 3) {
	const counts = new Map<string, number>();

	const keyOf = (toolName: string, input: Record<string, unknown>, cwd: string) => {
		const path = typeof input.path === "string" ? resolveToolPath(input.path, cwd) : "";
		return `${toolName}\0${path || (typeof input.command === "string" ? input.command.trim().replace(/\s+/g, " ") : JSON.stringify(input))}`;
	};

	return {
		record(
			toolName: string,
			input: Record<string, unknown>,
			isError: boolean,
			cwd = process.cwd(),
		): string | undefined {
			const key = keyOf(toolName, input, cwd);
			if (!isError) {
				counts.delete(key);
				return undefined;
			}
			const next = (counts.get(key) ?? 0) + 1;
			counts.set(key, next);
			if (next < threshold) return undefined;
			return `<system-interrupt>The same \`${toolName}\` call has failed ${next} times in a row. Stop repeating it; inspect the error and try a different approach.${typeof input.path === "string" && ["edit", "write", "apply_patch"].includes(toolName) ? " Re-read the file before editing it again." : ""}</system-interrupt>`;
		},
		reset() {
			counts.clear();
		},
	};
}

export function createTurnRecoveryExtension(threshold = 3): ExtensionFactory {
	return (pi) => {
		const tracker = createFailureLoopTracker(threshold);
		const guard = new ToolCallLoopGuard();
		const reset = () => {
			tracker.reset();
			guard.reset();
		};

		pi.on("agent_start", reset);
		pi.on("session_start", reset);

		pi.on("turn_end", (event) => {
			if (event.message.role !== "assistant") {
				guard.reset();
				return;
			}
			const detection = guard.recordTurn(event.message, event.toolResults);
			if (detection)
				pi.sendMessage(
					{
						customType: "argon.turn_recovery.loop",
						content: loopRedirect(detection),
						display: false,
						details: detection,
					},
					{ deliverAs: "steer" },
				);
		});

		pi.on("tool_result", (event, ctx) => {
			const hint = tracker.record(event.toolName, event.input, event.isError, ctx.cwd);
			if (!hint) return;
			return {
				content: [...event.content, { type: "text" as const, text: `\n\n${hint}` }],
			};
		});
	};
}
