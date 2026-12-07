import { languageFor } from "@/lib/file-links";
import type { CommentedDiffRow, ReviewComment } from "@/stores/review-comments";

/** Lines and characters of a snippet kept in the message; the location still names the whole range. */
const MAX_SNIPPET_LINES = 40;
const MAX_SNIPPET_CHARS = 4000;

/** A backend path relative to `cwd` when it lies inside it (string only, no IO: paths stay opaque). */
export function pathForAgent(cwd: string, path: string): string {
	for (const sep of ["/", "\\"]) {
		const base = cwd.endsWith(sep) ? cwd : cwd + sep;
		if (path.startsWith(base)) return path.slice(base.length);
	}
	return path;
}

/** Join a repository root and a path relative to it, with the root's separator. */
export function joinPath(root: string, relative: string): string {
	const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
	return root.endsWith(sep) ? root + relative : root + sep + relative;
}

function range(first: number, last: number): string {
	return first === last ? String(first) : `${first}-${last}`;
}

function fenced(text: string, language: string): string {
	const lines = text.split("\n");
	let body = lines.length > MAX_SNIPPET_LINES ? [...lines.slice(0, MAX_SNIPPET_LINES), "…"].join("\n") : text;
	if (body.length > MAX_SNIPPET_CHARS) body = `${body.slice(0, MAX_SNIPPET_CHARS)}…`;
	let fence = "```";
	while (body.includes(fence)) fence += "`";
	return `${fence}${language}\n${body}\n${fence}`;
}

function diffLocation(rows: readonly CommentedDiffRow[]): { lines?: string; removed?: string } {
	const current = rows.filter((r) => r.kind !== "del").map((r) => r.line);
	if (current.length > 0) return { lines: range(Math.min(...current), Math.max(...current)) };
	const old = rows.map((r) => r.line);
	return { removed: range(Math.min(...old), Math.max(...old)) };
}

export interface ReviewStrings {
	/** First line of the message. */
	header: string;
	/** Note for a comment on removed lines only, given the old-file range. */
	removedLines: (range: string) => string;
	/** Note when a file comment's buffer has unsaved edits in the editor. */
	unsavedEdits?: string;
}

/**
 * The message the comments of one cwd become: each comment's location (`path:lines`), the lines it is
 * about and its text, in the order written. Markdown, so it reads well in the transcript too.
 */
export function formatReviewComments(
	cwd: string,
	comments: readonly ReviewComment[],
	strings: ReviewStrings,
	/** Current lines of a file comment's buffer, when the buffer is still open (they may have moved). */
	current?: (
		comment: ReviewComment & { source: "file" },
	) => { startLine: number; endLine: number; snippet: string; unsaved?: boolean } | undefined,
): string {
	const blocks = comments
		.filter((c) => c.body.trim())
		.map((comment) => {
			const path = pathForAgent(cwd, comment.path);
			if (comment.source === "file") {
				const lines = current?.(comment);
				const resolved = lines ?? comment;
				const language = languageFor(comment.path, () => true) ?? "";
				const note = lines?.unsaved && strings.unsavedEdits ? ` (${strings.unsavedEdits})` : "";
				return [
					`\`${path}:${range(resolved.startLine, resolved.endLine)}\`${note}`,
					fenced(resolved.snippet, language),
					comment.body.trim(),
				].join("\n");
			}
			const where = diffLocation(comment.rows);
			const notes = [comment.label, where.removed !== undefined ? strings.removedLines(where.removed) : undefined]
				.filter(Boolean)
				.join(", ");
			const location = where.lines !== undefined ? `${path}:${where.lines}` : path;
			const snippet = comment.rows
				.map((r) => `${r.kind === "add" ? "+" : r.kind === "del" ? "-" : " "}${r.text}`)
				.join("\n");
			return [`\`${location}\` (${notes})`, fenced(snippet, "diff"), comment.body.trim()].join("\n");
		});
	return [strings.header, ...blocks].join("\n\n");
}
