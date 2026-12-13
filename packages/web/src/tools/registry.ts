/**
 * Tool display (decisions D13). The backend describes each call as a `ToolDisplay` (by meaning, not by
 * tool name); this registry picks the renderer: a per-tool override (source + name)
 * first, then the renderer for the display kind, then the generic one. Unknown kinds from a newer
 * backend therefore degrade to the generic card instead of failing.
 */

import type { AssistantBlock, FileDiff, ToolCallState, ToolDisplay, TranscriptItem } from "@argon/shared";
import type { ComponentType, ReactNode } from "react";
import { create } from "zustand";

/** Everything a renderer may need about one call. */
export interface ToolView {
	toolCallId: string;
	name: string;
	source?: string;
	display: ToolDisplay;
	args: unknown;
	argsText?: string;
	/** Execution state; absent until the call starts. */
	tool?: ToolCallState;
	/** Calls this one made (e.g. from a codemode script), in order. */
	children: ToolCallState[];
	/** Renders `children` as nested cards; renderers that set `placesChildren` call it themselves. */
	renderChildren: () => ReactNode;
}

export interface ToolRenderer {
	/** Successful output shown independently of process folding. */
	Artifact?: ComponentType<{ view: ToolView }>;
	/** Header line next to the title. Defaults to `display.summary`. */
	summary?: (view: ToolView) => string;
	/** Expanded card content. */
	Body: ComponentType<{ view: ToolView }>;
	/** Shown below the header whether or not the card is expanded (e.g. a generated image, live command output). */
	Inline?: ComponentType<{ view: ToolView; open?: boolean }>;
	/** What the approval card shows before the call runs. `diffs` is the backend's preview, if any. */
	Preview?: ComponentType<{ view: ToolView; diffs?: FileDiff[] }>;
	/** Body places the nested calls itself (via view.renderChildren); otherwise the card appends them. */
	placesChildren?: boolean;
	/**
	 * Stays in view outside process folds (decisions D45). Defaults to whether the renderer has an Inline
	 * view. Being pinned changes where a call shows, not how: it is still one process line.
	 */
	pinned?: boolean;
	/**
	 * Draws a pinned call's whole line in place of the default header and body (e.g. a subagent's live
	 * record, which opens its own transcript). Renders `fallback`, the default line, when it has nothing.
	 */
	Line?: ComponentType<{ view: ToolView; fallback: ReactNode }>;
	/** Facts at the end of the default header line (e.g. a search's sources). */
	Trailing?: ComponentType<{ view: ToolView }>;
}

const kindRenderers = new Map<string, ToolRenderer>();
type Media = "imagegen" | "web_search";

/** Row placement is a host decision. Activating or withdrawing a card must not regroup the transcript. */
export function mediaKind(source?: string, name?: string): Media | undefined {
	if (source !== "builtin") return;
	if (name === "codex_imagegen") return "imagegen";
	if (name === "web_run" || name === "web_search" || name === "url_context") return "web_search";
}

/** One atomic set of native presentations, keyed by exact (source, name) via mediaKind. */
const useMedia = create<{ current?: Record<Media, ToolRenderer> }>(() => ({}));

export function publishMedia(current: Record<Media, ToolRenderer>) {
	useMedia.setState({ current });
	return () => {
		if (useMedia.getState().current === current) useMedia.setState({ current: undefined });
	};
}

export function useMediaRenderer(view: ToolView) {
	const kind = mediaKind(view.source, view.name);
	return useMedia((s) => kind && s.current?.[kind]);
}

/** Renderer for one display kind. */
export function registerKindRenderer(kind: ToolDisplay["kind"], renderer: ToolRenderer): void {
	kindRenderers.set(kind, renderer);
}

let extensionViewRenderer: ToolRenderer | undefined;

/**
 * How calls whose tool draws itself (pi's renderCall / renderResult, `ToolCallState.extensionView`)
 * are shown. Its parts reach the renderer the call would otherwise use through `baseRendererFor`.
 */
export function setExtensionViewRenderer(renderer: ToolRenderer): void {
	extensionViewRenderer = renderer;
}

export function kindRendererFor(view: ToolView): ToolRenderer {
	const renderer = kindRenderers.get(view.display.kind) ?? kindRenderers.get("generic");
	if (!renderer) throw new Error("No generic tool renderer registered");
	return renderer;
}

/** The renderer for the call, ignoring any extension view. */
export function baseRendererFor(view: ToolView): ToolRenderer {
	const kind = mediaKind(view.source, view.name);
	return (kind && useMedia.getState().current?.[kind]) ?? kindRendererFor(view);
}

export function rendererFor(view: ToolView): ToolRenderer {
	const ext = view.tool?.extensionView;
	if (extensionViewRenderer && (ext?.call?.length || ext?.result?.length)) return extensionViewRenderer;
	return baseRendererFor(view);
}

/** What identifies a call: its transcript block, or for a nested call its own state. */
export type ToolCallRef = Pick<ToolCallState, "toolCallId" | "name" | "args" | "display" | "source"> & {
	argsText?: string;
};

/** Calls a script made are listed as steps of their own, never nested here (D45). */
export function viewFor(call: ToolCallRef, tool?: ToolCallState): ToolView {
	if (tool?.process) tool = { ...tool, output: tool.process.output, durationMs: tool.process.durationMs };
	const args = tool?.args ?? call.args;
	const source = call.source ?? tool?.source ?? tool?.recordedSource;
	const mismatch =
		tool &&
		(tool.toolCallId !== call.toolCallId ||
			tool.name !== call.name ||
			(tool.source !== undefined && tool.source !== source) ||
			(tool.recordedSource !== undefined && tool.recordedSource !== source));
	return {
		toolCallId: call.toolCallId,
		name: call.name,
		source: mismatch ? undefined : source,
		display: displayFor(call.name, args, call.display ?? tool?.display, call.argsText),
		args,
		argsText: call.argsText,
		tool,
		children: [],
		renderChildren: () => null,
	};
}

/**
 * The standalone output of a finished call, shown outside process folds, with the same view the call's
 * card resolves (source override, inferred display). Undefined while the call has nothing to show.
 */
export function artifactFor(
	call: ToolCallRef,
	tool: ToolCallState | undefined,
): { view: ToolView; Artifact: ComponentType<{ view: ToolView }> } | undefined {
	if (tool?.status !== "done" || !tool.imageCount) return undefined;
	const view = viewFor(call, tool);
	const Artifact = rendererFor(view).Artifact;
	return Artifact ? { view, Artifact } : undefined;
}

/** The backend's description, or an inferred one while the call streams or when the backend sent none. */
export function displayFor(
	name: string,
	args: unknown,
	display: ToolDisplay | undefined,
	argsText?: string,
): ToolDisplay {
	if (name === "write_stdin") {
		const input = args as { session_id?: number; terminate?: boolean; chars?: unknown } | undefined;
		const id = Number.isSafeInteger(input?.session_id) ? `#${input?.session_id}` : "";
		// JSON escaping keeps newlines and control keys such as Ctrl-C (\u0003) visible.
		const chars = typeof input?.chars === "string" && input.chars ? JSON.stringify(input.chars) : "";
		return {
			kind: "generic",
			title: input?.terminate ? "terminate_process" : chars ? "send_input" : name,
			summary: chars ? `${id} ${chars.length > 200 ? `${chars.slice(0, 199)}…` : chars}`.trim() : id,
		};
	}
	if (display) return display;
	const inferred = inferStreamingDisplay(name, args, argsText);
	if (inferred) return inferred;
	// Arguments still streaming: the raw JSON is noise, show what it says so far.
	const summary = compactArgs(args) || (argsText === undefined ? "" : partialArgsSummary(argsText));
	return { kind: "generic", title: name, summary };
}

function inferStreamingDisplay(name: string, args: unknown, argsText?: string): ToolDisplay | undefined {
	switch (name) {
		case "bash":
		case "powershell":
		case "exec_command": {
			const command = argField(args, argsText, [name === "exec_command" ? "cmd" : "command"], true) ?? "";
			const firstLine = command.split(/\r\n?|\n/, 1)[0] ?? "";
			return { kind: "shell", title: name, command, summary: firstLine };
		}
		case "view_image":
		case "read": {
			const path = argField(args, argsText, ["path", "file_path"]) ?? "";
			return { kind: "file_read", title: name, path, summary: path };
		}
		case "edit":
		case "write": {
			const path = argField(args, argsText, ["path", "file_path"]) ?? "";
			const files = path ? [name === "edit" ? { path, op: "update" as const } : { path }] : [];
			return { kind: "file_change", title: name, files, summary: path };
		}
		case "apply_patch": {
			const patch = argField(args, argsText, ["input"], true) ?? argsText ?? "";
			const files = streamingPatchFiles(patch);
			const summary = files.length ? `${files[0]!.path}${files.length > 1 ? ` +${files.length - 1}` : ""}` : "";
			return { kind: "file_change", title: name, files, summary };
		}
		case "grep":
		case "find": {
			const pattern = argField(args, argsText, ["pattern"]) ?? "";
			const path = argField(args, argsText, ["path"]);
			return {
				kind: "search",
				title: name,
				mode: name === "grep" ? "content" : "files",
				pattern,
				...(path ? { path } : {}),
				summary: pattern && path ? `${pattern} · ${path}` : pattern || path || "",
			};
		}
		case "ls": {
			const path = argField(args, argsText, ["path"]) ?? "";
			return { kind: "search", title: name, mode: "list", path, summary: path };
		}
		case "codemode": {
			const source = argField(args, argsText, ["code"], true) ?? "";
			const summary =
				source
					.split(/\r\n?|\n/)
					.map((line) => line.trim())
					.find((line) => line && !line.startsWith("// @options:")) ?? "";
			return { kind: "script", title: name, language: "javascript", source, summary };
		}
		case "exec": {
			const source = argField(args, argsText, ["code"], true) ?? "";
			const summary =
				source
					.split(/\r\n?|\n/)
					.map((line) => line.trim())
					.find(Boolean) ?? "";
			return { kind: "script", title: name, language: "typescript", source, summary };
		}
		case "run_code": {
			const source = argField(args, argsText, ["code"], true) ?? "";
			const desc = argField(args, argsText, ["description"]);
			const summary =
				desc?.trim() ||
				source
					.split(/\r\n?|\n/)
					.map((line) => line.trim())
					.find(Boolean) ||
				"";
			return { kind: "script", title: name, language: "typescript", source, summary };
		}
		case "wait": {
			const cellId = argField(args, argsText, ["cell_id"]) ?? "";
			return { kind: "generic", title: name, summary: cellId };
		}
		case "Agent": {
			const description = argField(args, argsText, ["description"]) ?? "";
			const agent = argField(args, argsText, ["subagent_type"]) || "general-purpose";
			return { kind: "agent", title: name, agent, description, summary: description };
		}
		case "subagent": {
			const task = argField(args, argsText, ["task"], true) ?? "";
			const agent = argField(args, argsText, ["agent"]) || "worker";
			const firstLine = (task.trim().split(/\r\n?|\n/, 1)[0] ?? "").slice(0, 120);
			return {
				kind: "subagent",
				title: name,
				mode: "single",
				runs: firstLine ? [{ agent, task, status: "running" }] : [],
				summary: firstLine ? `${agent}: ${firstLine}` : "",
			};
		}
		default:
			return undefined;
	}
}

function argField(
	args: unknown,
	argsText: string | undefined,
	keys: readonly string[],
	keepNewlines = false,
): string | undefined {
	if (args && typeof args === "object" && !Array.isArray(args)) {
		const record = args as Record<string, unknown>;
		for (const key of keys) {
			if (typeof record[key] === "string") return record[key];
		}
	}
	if (argsText === undefined) return undefined;
	for (const key of keys) {
		const match = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(argsText);
		if (match?.[1] !== undefined) {
			const raw = unescapeJson(match[1]);
			return keepNewlines ? raw.trim() : raw.replace(/\s+/g, " ").trim().slice(0, 200);
		}
	}
	return undefined;
}

function streamingPatchFiles(
	patch: string,
): { path: string; op?: "add" | "update" | "delete" | "move"; movePath?: string }[] {
	const files: { path: string; op?: "add" | "update" | "delete" | "move"; movePath?: string }[] = [];
	for (const match of patch.matchAll(/^\*\*\*\s+(Add|Update|Delete)\s+File:\s*(.+?)\s*$/gm)) {
		const kind = match[1];
		const path = match[2]?.trim();
		if (!path) continue;
		const op = kind === "Add" ? "add" : kind === "Delete" ? "delete" : "update";
		files.push({ path, op });
	}
	return files;
}

/** Keys whose value describes a call best, in order of preference. */
const SUMMARY_KEYS = ["command", "cmd", "path", "file_path", "pattern", "query", "url", "code"];

/**
 * The most telling string value in incomplete JSON arguments (`{"command":"ls -l`), or "" until one
 * appears. Never shows the raw JSON.
 */
export function partialArgsSummary(argsText: string): string {
	for (const key of SUMMARY_KEYS) {
		const match = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(argsText);
		if (match?.[1] !== undefined) return unescapeJson(match[1]).replace(/\s+/g, " ").trim().slice(0, 120);
	}
	return "";
}

function unescapeJson(value: string): string {
	// A trailing lone backslash is an escape cut in half.
	const whole = value.replace(/(^|[^\\])(\\\\)*\\$/, "$1$2");
	try {
		return JSON.parse(`"${whole}"`) as string;
	} catch {
		return whole;
	}
}

export function compactArgs(args: unknown): string {
	if (args === undefined) return "";
	const json = JSON.stringify(args);
	return json && json !== "{}" ? json.slice(0, 120) : "";
}

type ToolCallBlock = Extract<AssistantBlock, { type: "toolCall" }>;

/** The transcript block of a call, which carries its display (e.g. for the approval card). */
export function findToolCallBlock(items: readonly TranscriptItem[], toolCallId: string): ToolCallBlock | undefined {
	for (let i = items.length - 1; i >= 0; i--) {
		const item = items[i];
		if (item?.kind !== "assistant") continue;
		for (const block of item.blocks) {
			if (block.type === "toolCall" && block.toolCallId === toolCallId) return block;
		}
	}
	return undefined;
}

// The reducer replaces the tools record on change. Reuse one index across all turns and text deltas.
const childrenByTools = new WeakMap<Record<string, ToolCallState>, Map<string, ToolCallState[]>>();

/** Nested calls of `toolCallId`, ordered by their `<parent>/<n>` suffix. */
export function childToolsOf(tools: Record<string, ToolCallState>, toolCallId: string): readonly ToolCallState[] {
	let index = childrenByTools.get(tools);
	if (!index) {
		index = new Map<string, ToolCallState[]>();
		for (const tool of Object.values(tools)) {
			const parent = tool.parentToolCallId;
			if (!parent) continue;
			const siblings = index.get(parent);
			if (siblings) siblings.push(tool);
			else index.set(parent, [tool]);
		}
		for (const [parent, siblings] of index) {
			const order = (tool: ToolCallState) => Number(tool.toolCallId.slice(parent.length + 1).split("/")[0]);
			siblings.sort((a, b) => order(a) - order(b) || a.toolCallId.localeCompare(b.toolCallId));
		}
		childrenByTools.set(tools, index);
	}
	return index.get(toolCallId) ?? [];
}
