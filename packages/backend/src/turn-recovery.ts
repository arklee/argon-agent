import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

export function createFailureLoopTracker(threshold = 3) {
	const counts = new Map<string, number>();

	const keyOf = (toolName: string, input: Record<string, unknown>) => {
		const path = typeof input.path === "string" ? input.path.trim() : "";
		return path ? `${toolName}\0${path}` : toolName;
	};

	return {
		record(toolName: string, input: Record<string, unknown>, isError: boolean): string | undefined {
			const key = keyOf(toolName, input);
			if (!isError) {
				counts.delete(key);
				return undefined;
			}
			const next = (counts.get(key) ?? 0) + 1;
			counts.set(key, next);
			if (next < threshold) return undefined;
			return `<system-interrupt>The \`${toolName}\` tool has failed ${next} times in a row. Stop repeating the same call; re-read the file or inspect the error and try a different approach.</system-interrupt>`;
		},
		reset() {
			counts.clear();
		},
	};
}

export function createTurnRecoveryExtension(threshold = 3): ExtensionFactory {
	return (pi) => {
		const tracker = createFailureLoopTracker(threshold);
		const reset = () => tracker.reset();

		pi.on("agent_start", reset);
		pi.on("session_start", reset);

		pi.on("tool_result", (event) => {
			const hint = tracker.record(event.toolName, event.input, event.isError);
			if (!hint) return;
			return {
				content: [...event.content, { type: "text" as const, text: `\n\n${hint}` }],
			};
		});
	};
}
