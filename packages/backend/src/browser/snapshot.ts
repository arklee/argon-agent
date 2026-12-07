/**
 * Page snapshots for the browser tool, using Playwright's AI aria snapshot (`mode: "ai"`).
 * Every node carries a `[ref=e3]` (iframes: `f1e2`) that resolves back via the `aria-ref=`
 * selector, so refs work across iframes and stay bound to their DOM node (decisions D41).
 */

import type { Locator, Page } from "playwright-core";

export interface SnapshotResult {
	text: string;
	fullText: string;
	truncated: boolean;
	totalLines: number;
}

/** Truncates a snapshot to `maxChars`, keeping the full text for spilling to disk. */
export function truncateSnapshot(raw: string, maxChars = 12_000): SnapshotResult {
	const lines = raw.split("\n");
	const out: string[] = [];
	let chars = 0;
	for (const line of lines) {
		if (chars + line.length + 1 > maxChars) break;
		out.push(line);
		chars += line.length + 1;
	}
	const truncated = out.length < lines.length;
	if (truncated) out.push(`... (snapshot truncated at ${maxChars} chars; ${lines.length - out.length} lines omitted)`);
	return { text: out.join("\n"), fullText: raw, truncated, totalLines: lines.length };
}
export async function capturePageSnapshot(
	page: Page,
	maxChars = 12_000,
	target?: Locator,
	depth?: number,
): Promise<SnapshotResult> {
	const raw = await (target ?? page).ariaSnapshot({ mode: "ai", depth });
	return truncateSnapshot(raw, maxChars);
}

export interface SnapshotFindResult {
	matches: number;
	text: string;
}

const REGEX_QUERY_RE = /^\/(.+)\/([dgimsuvy]*)$/;

export function findInSnapshot(fullText: string, query: string, contextLines = 2): SnapshotFindResult {
	const lines = fullText.split("\n");
	const regexMatch = REGEX_QUERY_RE.exec(query);
	let matcher: (line: string) => boolean;
	if (regexMatch) {
		const pattern = regexMatch[1] ?? "";
		const flags = regexMatch[2] ?? "";
		const re = new RegExp(pattern, flags);
		matcher = (line) => {
			re.lastIndex = 0;
			return re.test(line);
		};
	} else {
		const needle = query.toLowerCase();
		matcher = (line) => line.toLowerCase().includes(needle);
	}

	const matchIndices: number[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (matcher(lines[i] ?? "")) {
			matchIndices.push(i);
		}
	}

	if (matchIndices.length === 0) {
		return { matches: 0, text: `No matches found for "${query}".` };
	}

	const ctx = Math.max(0, Math.min(contextLines, 10));
	const ranges: Array<[number, number]> = [];
	for (const idx of matchIndices) {
		const start = Math.max(0, idx - ctx);
		const end = Math.min(lines.length - 1, idx + ctx);
		const prev = ranges[ranges.length - 1];
		if (prev && start <= prev[1] + 1) {
			prev[1] = Math.max(prev[1], end);
		} else {
			ranges.push([start, end]);
		}
	}

	const out: string[] = [];
	let totalChars = 0;
	const maxChars = 12_000;
	let truncated = false;

	for (let r = 0; r < ranges.length; r++) {
		const [start, end] = ranges[r]!;
		if (r > 0) {
			out.push("---");
			totalChars += 4;
		}
		for (let i = start; i <= end; i++) {
			const lineStr = `${i + 1}: ${lines[i] ?? ""}`;
			if (totalChars + lineStr.length + 1 > maxChars) {
				truncated = true;
				break;
			}
			out.push(lineStr);
			totalChars += lineStr.length + 1;
		}
		if (truncated) break;
	}

	if (truncated) {
		out.push(`... (search results truncated at ${maxChars} chars)`);
	}

	return {
		matches: matchIndices.length,
		text: out.join("\n"),
	};
}

// aria-ref= is an undocumented selector shared by playwright-cli and playwright-mcp; see decisions D41.
export async function resolveRef(page: Page, rawRef: string): Promise<Locator> {
	const ref = rawRef.replace(/^@/, "");
	if (!/^(f\d+)?e\d+$/.test(ref)) throw new Error(`Invalid element ref "${rawRef}". Expected e3 or f1e2.`);
	const locator = page.locator(`aria-ref=${ref}`);
	if ((await locator.count()) === 0)
		throw new Error(
			`Element ref "${ref}" no longer exists on the current page (the page changed or the ref came from another tab). Take a new snapshot.`,
		);
	return locator;
}
