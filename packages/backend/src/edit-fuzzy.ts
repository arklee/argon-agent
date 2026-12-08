import { readFile } from "node:fs/promises";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { resolveToolPath } from "./tool-path.ts";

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

	const matchedLines = matchedOldText.split(/\r?\n/);
	const mapping = new Map<string, string>();
	for (let i = 0; i < needleLines.length; i++) {
		if (!needleLines[i]!.trim()) continue;
		const from = leadingIndent(needleLines[i]!);
		const to = leadingIndent(matchedLines[i]!);
		if (mapping.has(from) && mapping.get(from) !== to) return undefined;
		mapping.set(from, to);
	}
	const pairs = [...mapping.entries()].sort((a, b) => a[0].length - b[0].length);
	const valid = (indents: string[]) => {
		const joined = indents.join("");
		return !(joined.includes(" ") && joined.includes("\t"));
	};
	if (!valid(pairs.map(([a]) => a)) || !valid(pairs.map(([, b]) => b))) return undefined;
	for (let i = 1; i < pairs.length; i++) {
		if (pairs[i]![1].length <= pairs[i - 1]![1].length) return undefined;
	}
	const base = pairs[0]!;
	const delta = (values: number[]) => {
		const sorted = [...new Set(values)].sort((a, b) => a - b);
		return Math.min(...sorted.slice(1).map((v, i) => v - sorted[i]!));
	};
	const newLines = newText.split(/\r?\n/);
	const newIndents = newLines.filter((line) => line.trim()).map(leadingIndent);
	if (!valid([...pairs.map(([a]) => a), ...newIndents])) return undefined;
	const needleUnit = delta(
		pairs.length > 1 ? pairs.map(([a]) => a.length) : [base[0].length, ...newIndents.map((i) => i.length)],
	);
	let fileUnit = delta(pairs.map(([, b]) => b.length));
	const fileIndents = content
		.split(/\r?\n/)
		.filter((line) => line.trim())
		.map(leadingIndent);
	if (!Number.isFinite(fileUnit)) {
		if (!valid(fileIndents)) return undefined;
		if (fileIndents.some((indent) => indent.includes("\t"))) fileUnit = 1;
		else {
			const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
			fileUnit = fileIndents.reduce((n, indent) => gcd(n, indent.length), 0) || 4;
		}
	}
	const mappedIndents = pairs.map(([, indent]) => indent).join("");
	const fileChar = mappedIndents
		? mappedIndents.includes("\t")
			? "\t"
			: " "
		: fileIndents.some((indent) => indent.includes("\t"))
			? "\t"
			: " ";
	const adjusted: string[] = [];
	for (const line of newLines) {
		if (!line.trim()) {
			adjusted.push(line);
			continue;
		}
		const indent = leadingIndent(line);
		let target = mapping.get(indent);
		if (target === undefined) {
			const level = (indent.length - base[0].length) / needleUnit;
			if (!Number.isInteger(level) || level < 0) return undefined;
			target = base[1] + fileChar.repeat(level * fileUnit);
		}
		adjusted.push(target + line.slice(indent.length));
	}
	return { oldText: matchedOldText, newText: adjusted.join("\n") };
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
				content = await readFile(resolveToolPath(rawPath, ctx.cwd), "utf8");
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
			}
		});
	};
}
