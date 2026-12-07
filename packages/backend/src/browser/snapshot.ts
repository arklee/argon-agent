/**
 * Compact ARIA snapshot builder with stable short refs (`@e1`, `@e2`, ...).
 *
 * Takes Playwright's YAML-like `ariaSnapshot()` output and annotates interactive elements
 * with short refs so the LLM can target them via `click({ ref: "@e12" })` without guessing
 * CSS selectors or pixel coordinates.
 */

import type { Locator, Page } from "playwright-core";

export interface ElementRef {
	ref: string;
	role: string;
	name?: string;
	/** 0-based index among elements sharing the same `(role, name)` pair on the page. */
	nth: number;
}

export interface SnapshotResult {
	text: string;
	fullText: string;
	refs: Map<string, ElementRef>;
	truncated: boolean;
	totalLines: number;
}

const INTERACTIVE_ROLES = new Set([
	"button",
	"link",
	"textbox",
	"searchbox",
	"combobox",
	"checkbox",
	"radio",
	"switch",
	"tab",
	"menuitem",
	"menuitemcheckbox",
	"menuitemradio",
	"option",
	"slider",
	"spinbutton",
	"treeitem",
]);

/**
 * Matches a Playwright ARIA snapshot line such as:
 *   `  - button "Sign in" [disabled]`
 *   `  - textbox "Email": foo@bar.com`
 *   `  - link "Home"`
 *   `  - combobox`
 */
const ARIA_LINE_RE = /^(\s*-\s+)([a-z]+)(?:\s+"((?:[^"\\]|\\.)*)")?(.*)$/;

function unescapeQuoted(raw: string): string {
	return raw.replace(/\\(["\\])/g, "$1");
}

export function annotateAriaSnapshot(rawSnapshot: string, maxChars = 12_000): SnapshotResult {
	const lines = rawSnapshot.split("\n");
	const refs = new Map<string, ElementRef>();
	const roleNameCounts = new Map<string, number>();
	const outLines: string[] = [];
	const allLines: string[] = [];

	let refCounter = 0;
	let charCount = 0;
	let truncated = false;

	for (const line of lines) {
		let formatted = line;
		const match = ARIA_LINE_RE.exec(line);
		if (match) {
			const prefix = match[1] ?? "";
			const role = match[2] ?? "";
			const rawName = match[3];
			const rest = match[4] ?? "";

			if (INTERACTIVE_ROLES.has(role)) {
				const name = rawName !== undefined ? unescapeQuoted(rawName) : undefined;
				const key = `${role}\0${name ?? ""}`;
				const nth = roleNameCounts.get(key) ?? 0;
				roleNameCounts.set(key, nth + 1);

				refCounter += 1;
				const ref = `@e${refCounter}`;
				refs.set(ref, { ref, role, name, nth });

				const namePart = rawName !== undefined ? ` "${rawName}"` : "";
				formatted = `${prefix}${role}${namePart} [${ref}]${rest}`;
			}
		}

		allLines.push(formatted);
		if (!truncated) {
			if (charCount + formatted.length + 1 > maxChars) {
				truncated = true;
			} else {
				outLines.push(formatted);
				charCount += formatted.length + 1;
			}
		}
	}

	if (truncated) {
		outLines.push(`... (snapshot truncated at ${maxChars} chars; ${lines.length - outLines.length} lines omitted)`);
	}

	return {
		text: outLines.join("\n"),
		fullText: allLines.join("\n"),
		refs,
		truncated,
		totalLines: lines.length,
	};
}

export async function capturePageSnapshot(page: Page, maxChars = 12_000, target?: Locator): Promise<SnapshotResult> {
	const raw = await (target ?? page.locator(":root")).ariaSnapshot();
	return annotateAriaSnapshot(raw, maxChars);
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

/**
 * Resolves a ref (e.g. `@e3` or `e3`) back to a Playwright Locator.
 */
export function resolveRefLocator(page: Page, refs: Map<string, ElementRef>, rawRef: string): Locator {
	const normalized = rawRef.startsWith("@") ? rawRef : `@${rawRef}`;
	const entry = refs.get(normalized);
	if (!entry) {
		throw new Error(`Unknown element ref "${rawRef}". Call snapshot first to get fresh refs for the current page.`);
	}
	const role = entry.role as Parameters<Page["getByRole"]>[0];
	const locator =
		entry.name !== undefined ? page.getByRole(role, { name: entry.name, exact: true }) : page.getByRole(role);
	return locator.nth(entry.nth);
}
