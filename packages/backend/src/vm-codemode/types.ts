import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";

export type VmStateMode = "stateless" | "scoped-repl";

export interface VmToolBinding {
	/** Canonical tool name dispatched to host `callTool`. */
	name: string;
	/** JavaScript property name exposed on `globalThis.tools`. */
	exposed: string;
	/** Optional description for `ALL_TOOLS`. */
	description?: string;
	signature?: string;
	/** Guidelines exposed via `ALL_TOOLS`. */
	guidelines?: string[];
	/** Whether the tool is read-only (safe for concurrent execution under write barrier). */
	readOnly?: boolean;
}

export interface VmToolResult {
	/** Structured or JSON-compatible value delivered to the script. */
	value: unknown;
	/** Host-authored text shown when the unmodified `value` is passed directly to `inspect()` or `text()`. */
	inspectText?: string;
	/** Ordered content for inspecting an unmodified tool result that includes images. */
	inspectBlocks?: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
}

export type VmOutputItem =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string; detail?: string }
	| { type: "console"; text: string };

export interface VmBindingSummary {
	name: string;
	kind: string;
	summary: string;
}

export interface VmRunOptions extends VmProgress {
	dynamicPrefixes?: string[];
	namespaceFor?: (name: string) => string | undefined;
	waitForNamespace?: (name: string, signal: AbortSignal) => Promise<void> | undefined;
	code: string;
	enableNotify?: boolean;
	stateMode: VmStateMode;
	stripTypes: boolean;
	allowTopLevelReturn: boolean;
	discardReturn: boolean;
	errorClass: "Error" | "ToolCallError";
	timeoutMs?: number;
	yieldTimeMs?: number;
	maxOutputChars?: number;
	/** Buffer limit between yielding and receiving the next wait's budget. */
	pendingOutputChars?: number;
	maxToolCalls?: number;
	maxParallelCalls?: number;
	enforceWriteBarrier?: boolean;
	pauseTimersOnToolCalls?: boolean;
	tools: readonly VmToolBinding[];
	callTool: (name: string, args: unknown, signal: AbortSignal, parent?: ExtensionToolContext) => Promise<VmToolResult>;
	signal?: AbortSignal;
}

export interface VmProgress {
	/** pi binds executeTool to one invocation, never to the lifetime of the cell. */
	toolContext?: ExtensionToolContext;
	onWaiting?: (names: string[]) => void;
	onNotify?: (text: string) => void;
}

export interface VmWaitOptions extends VmProgress {
	yieldTimeMs?: number;
	maxOutputChars?: number;
	terminate?: boolean;
	signal?: AbortSignal;
}

export type VmFailureKind = "syntax" | "exception" | "timeout" | "abort" | "quota" | "worker-exit";

export type VmRunOutcome =
	| {
			status: "completed";
			value?: unknown;
			output: VmOutputItem[];
			outputTruncated: boolean;
			bindings: VmBindingSummary[];
			durationMs: number;
	  }
	| {
			status: "yielded";
			cellId: string;
			output: VmOutputItem[];
			outputTruncated: boolean;
			durationMs: number;
	  }
	| {
			status: "failed";
			kind: VmFailureKind;
			error: string;
			output: VmOutputItem[];
			outputTruncated: boolean;
			bindings: VmBindingSummary[];
			stateReset: boolean;
			durationMs: number;
	  };
