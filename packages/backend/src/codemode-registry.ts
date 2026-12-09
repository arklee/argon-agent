export interface BuiltinCodemodeEntry {
	readonly toolName: string;
	readonly builtinPath: string;
}

/**
 * Single source of truth for built-in codemode orchestration entry tools.
 * These tools only dispatch other tools and never perform side effects themselves;
 * after verifying their built-in origin, they are auto-allowed while every nested
 * tool call goes through `evaluateToolCall`.
 */
export const BUILTIN_CODEMODE_ENTRIES: readonly BuiltinCodemodeEntry[] = [
	{ toolName: "codemode", builtinPath: "builtin:codemode" },
	{ toolName: "exec", builtinPath: "builtin:vm-codemode" },
	{ toolName: "wait", builtinPath: "builtin:vm-codemode" },
	{ toolName: "run_code", builtinPath: "builtin:vm-codemode" },
] as const;

export const CODEMODE_WRAPPER_TOOLS: ReadonlySet<string> = new Set(
	BUILTIN_CODEMODE_ENTRIES.map((entry) => entry.toolName),
);

export const BUILTIN_CODEMODE_AUTO_ALLOW: Record<string, string> = Object.fromEntries(
	BUILTIN_CODEMODE_ENTRIES.map((entry) => [entry.toolName, entry.builtinPath]),
);
