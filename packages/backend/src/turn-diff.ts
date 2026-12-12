import { readFile, stat } from "node:fs/promises";
import type { TurnDiff } from "@argon/shared";
import { generateDiffString, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { capDiff } from "./diff-preview.ts";
import { describeToolCall } from "./tool-display.ts";
import { resolveToolPath } from "./tool-path.ts";

export const TURN_DIFF_ENTRY = "argon.turn_diff";
type Content = string | null | undefined; // null = absent, undefined = unreadable
interface FileState {
	path: string;
	baseline: Promise<Content>;
	latest: Content;
}
interface Segment {
	id: string;
	ids: string[];
	files: Map<string, FileState>;
	last?: TurnDiff;
}

async function readContent(path: string): Promise<Content> {
	try {
		const info = await stat(path);
		if (!info.isFile() || info.size > 2 * 1024 * 1024) return undefined;
		const bytes = await readFile(path);
		if (bytes.length > 2 * 1024 * 1024 || bytes.includes(0)) return undefined;
		try {
			return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n/g, "\n");
		} catch {
			return undefined;
		}
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined;
	}
}

export class TurnDiffTracker {
	private segment?: Segment;
	private calls = new Map<string, { segment: Segment; paths: string[] }>();
	constructor(
		private readonly emit: (diff: TurnDiff) => void,
		private readonly persist: (diff: TurnDiff) => void,
	) {}

	async before(id: string, name: string, input: unknown, cwd: string): Promise<void> {
		const display = describeToolCall(name, input);
		if (display.kind !== "file_change") return;
		this.segment ??= { id, ids: [], files: new Map() };
		const segment = this.segment;
		segment.ids.push(id);
		const paths: string[] = [];
		for (const file of display.files)
			for (const named of [file.path, file.movePath]) {
				if (!named) continue;
				const absolute = resolveToolPath(named, cwd);
				if (!segment.files.has(absolute))
					segment.files.set(absolute, { path: named, baseline: readContent(absolute), latest: undefined });
				if (!paths.includes(absolute)) paths.push(absolute);
			}
		this.calls.set(id, { segment, paths });
		await Promise.all(paths.map((path) => segment.files.get(path)!.baseline));
	}

	async after(id: string): Promise<void> {
		const call = this.calls.get(id);
		if (!call) return;
		this.calls.delete(id);
		await Promise.all(
			call.paths.map(async (path) => {
				call.segment.files.get(path)!.latest = await readContent(path);
			}),
		);
		const diff = await this.snapshot(call.segment);
		call.segment.last = diff;
		this.emit(diff);
	}

	private async snapshot(segment: Segment): Promise<TurnDiff> {
		const files: TurnDiff["files"] = [];
		for (const file of segment.files.values()) {
			const before = await file.baseline;
			const after = file.latest;
			if (before !== undefined && after !== undefined && before === after) continue;
			files.push({
				path: file.path,
				...(before === undefined || after === undefined
					? {}
					: { diff: capDiff(generateDiffString(before ?? "", after ?? "").diff) }),
			});
		}
		return { id: segment.id, toolCallIds: [...segment.ids], files };
	}

	close(): void {
		const segment = this.segment;
		this.segment = undefined;
		if (segment?.last) this.persist(segment.last);
	}
}

export function createTurnDiffExtension(tracker: TurnDiffTracker): InlineExtension {
	return {
		name: "argon-turn-diff",
		hidden: true,
		factory: (pi) => {
			pi.on("tool_result", async (event) => {
				await tracker.after(event.toolCallId);
			});
		},
	};
}

interface PreparedCall {
	toolCall: { id: string; name: string };
	args: unknown;
	context?: { tools?: { name: string; execute: unknown }[] };
}

/** One hook at pi's shared boundary for model and nested calls. Capture the selected tool
 * before awaiting extensions, but only commit metadata and read files after approval. */
export function installTurnDiffHook(
	session: unknown,
	tracker: TurnDiffTracker,
	cwd: () => string,
	capture?: (call: PreparedCall, parentId?: string) => (() => void) | undefined,
): void {
	const hooks = session as {
		_beforeToolCall: (context: PreparedCall, parentId?: string) => Promise<{ block?: boolean } | undefined>;
	};
	const beforeToolCall = hooks._beforeToolCall.bind(session);
	hooks._beforeToolCall = async (context, parentId) => {
		const confirm = capture?.(context, parentId);
		const result = await beforeToolCall(context, parentId);
		if (!result?.block) {
			await tracker.before(context.toolCall.id, context.toolCall.name, context.args, cwd());
			confirm?.();
		}
		return result;
	};
}
