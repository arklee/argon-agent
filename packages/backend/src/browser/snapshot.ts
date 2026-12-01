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

export async function capturePageSnapshot(page: Page, maxChars = 12_000): Promise<SnapshotResult> {
	const raw = await page.locator(":root").ariaSnapshot();
	return annotateAriaSnapshot(raw, maxChars);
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
