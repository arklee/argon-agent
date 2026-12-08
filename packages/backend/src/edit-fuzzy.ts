import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

function leadingIndent(line: string): string {
	const match = /^[ \t]*/.exec(line);
	return match ? match[0] : "";
}

/**
 * If `oldText` does not match `content` verbatim, look for a unique line-trimmed match.
 * When found, return the exact slice from `content` as `oldText` and re-indent `newText`
 * to match the file's indentation.
 */
export function fuzzyRealignEdit(
	content: string,
	oldText: string,
	newText: string,
): { oldText: string; newText: string } | undefined {
	if (!oldText || content.includes(oldText)) return undefined;

	const needleLines = oldText.split(/\r?\n/);
	if (!needleLines.some((line) => line.trim().length > 0)) return undefined;

	// Split content while keeping line start/end offsets so we can slice verbatim.
	const fileLines: { trimmed: string; start: number; endWithoutNewline: number }[] = [];
	const lineRe = /[^\r\n]*(?:\r?\n|$)/g;
	for (let match = lineRe.exec(content); match !== null; match = lineRe.exec(content)) {
		if (match[0].length === 0) break;
		const raw = match[0];
		const lineBody = raw.replace(/\r?\n$/, "");
		fileLines.push({
			trimmed: lineBody.trim(),
			start: match.index,
			endWithoutNewline: match.index + lineBody.length,
		});
	}

	const count = needleLines.length;
	if (fileLines.length < count) return undefined;

	let matchedStart = -1;
	for (let i = 0; i <= fileLines.length - count; i++) {
		let allMatch = true;
		for (let j = 0; j < count; j++) {
			if (fileLines[i + j]!.trimmed !== needleLines[j]!.trim()) {
				allMatch = false;
				break;
			}
		}
		if (!allMatch) continue;
		if (matchedStart !== -1) return undefined; // Ambiguous match
		matchedStart = i;
	}

	if (matchedStart === -1) return undefined;

	const sliceStart = fileLines[matchedStart]!.start;
	const sliceEnd = fileLines[matchedStart + count - 1]!.endWithoutNewline;
	const matchedOldText = content.slice(sliceStart, sliceEnd);

	const firstNonEmptyIdx = needleLines.findIndex((l) => l.trim().length > 0);
	const origIndent = leadingIndent(needleLines[firstNonEmptyIdx]!);
	const matchedLines = matchedOldText.split(/\r?\n/);
	const fileIndent = leadingIndent(matchedLines[firstNonEmptyIdx] ?? "");

	if (origIndent === fileIndent) {
		return { oldText: matchedOldText, newText };
	}

	const adjustedNewText = newText
		.split(/\r?\n/)
		.map((line) => {
			if (line.trim().length === 0) return line;
			let rest = line;
			if (origIndent && rest.startsWith(origIndent)) {
				rest = rest.slice(origIndent.length);
			}
			// Convert any remaining leading space pairs to tabs when the file uses tab indentation.
			if (fileIndent.includes("\t") && !origIndent.includes("\t")) {
				rest = rest.replace(/^(?: {2})+/, (spaces) => "\t".repeat(spaces.length / 2));
			}
			return fileIndent + rest;
		})
		.join("\n");

	return { oldText: matchedOldText, newText: adjustedNewText };
}

export function createEditFuzzyExtension(): ExtensionFactory {
	return (pi) => {
		pi.on("tool_call", async (event, ctx) => {
			if (event.toolName !== "edit") return;
			const input = event.input as Record<string, unknown> | undefined;
			if (!input) return;
			const rawPath = input.path;
			if (typeof rawPath !== "string" || !rawPath.trim()) return;

			let content: string;
			try {
				content = await readFile(resolve(ctx.cwd, rawPath), "utf8");
			} catch {
				return;
			}

			if (Array.isArray(input.edits)) {
				for (const item of input.edits) {
					if (!item || typeof item !== "object") continue;
					const edit = item as { oldText?: unknown; newText?: unknown };
					if (typeof edit.oldText !== "string" || typeof edit.newText !== "string") continue;
					const realigned = fuzzyRealignEdit(content, edit.oldText, edit.newText);
					if (realigned) {
						edit.oldText = realigned.oldText;
						edit.newText = realigned.newText;
					}
				}
			} else if (typeof input.oldText === "string" && typeof input.newText === "string") {
				const realigned = fuzzyRealignEdit(content, input.oldText, input.newText);
				if (realigned) {
					input.oldText = realigned.oldText;
					input.newText = realigned.newText;
				}
			}
		});
	};
}
