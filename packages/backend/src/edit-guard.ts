import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

export function normalizeGuardPath(path: string): string {
	return path.trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

export function createEditGuardState() {
	const seenPaths = new Set<string>();

	return {
		recordToolResult(toolName: string, input: Record<string, unknown>, isError: boolean) {
			if (isError || (toolName !== "read" && toolName !== "write")) return;
			const rawPath = input.path;
			if (typeof rawPath !== "string" || !rawPath.trim()) return;
			seenPaths.add(normalizeGuardPath(rawPath));
		},
		checkEditCall(
			input: Record<string, unknown>,
			availableTools: readonly string[],
		): { block: boolean; reason?: string } {
			if (!availableTools.includes("read")) return { block: false };
			const rawPath = input.path;
			if (typeof rawPath !== "string" || !rawPath.trim()) return { block: false };
			const norm = normalizeGuardPath(rawPath);
			if (seenPaths.has(norm)) return { block: false };
			return {
				block: true,
				reason: `Blocked: read "${rawPath}" with the \`read\` tool before editing it.`,
			};
		},
		reset() {
			seenPaths.clear();
		},
	};
}

export function createEditGuardExtension(): ExtensionFactory {
	return (pi) => {
		const state = createEditGuardState();
		const reset = () => state.reset();

		pi.on("session_start", reset);
		pi.on("session_tree", reset);

		pi.on("tool_result", (event) => {
			state.recordToolResult(event.toolName, event.input, event.isError);
		});

		pi.on("tool_call", (event) => {
			if (event.toolName !== "edit") return;
			const res = state.checkEditCall(event.input, pi.getActiveTools());
			if (res.block) return { block: true, reason: res.reason };
		});
	};
}
