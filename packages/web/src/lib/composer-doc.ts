import type { JSONContent } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { type FileAttachment, type FileAttachmentSource, fileReference } from "@/lib/file-attachments";
import type { Paste } from "@/lib/pastes";

export interface ComposerPasteAttr {
	id: number;
	text: string;
	marker: string;
}

export interface ComposerFileAttr {
	id: string;
	name: string;
	ref: string;
	openPath: string;
	isDir: boolean;
	source: FileAttachmentSource;
}

interface InlineToken {
	token: string;
	node: JSONContent;
}

function tokenizeLine(line: string, tokens: readonly InlineToken[]): JSONContent[] {
	if (!line) return [];
	if (tokens.length === 0) return [{ type: "text", text: line }];

	const nodes: JSONContent[] = [];
	let pos = 0;

	while (pos < line.length) {
		let bestIdx = -1;
		let bestToken: InlineToken | undefined;

		for (const item of tokens) {
			if (!item.token) continue;
			const idx = line.indexOf(item.token, pos);
			if (
				idx !== -1 &&
				(bestIdx === -1 || idx < bestIdx || (idx === bestIdx && item.token.length > (bestToken?.token.length ?? 0)))
			) {
				bestIdx = idx;
				bestToken = item;
			}
		}

		if (bestIdx === -1 || !bestToken) {
			nodes.push({ type: "text", text: line.slice(pos) });
			break;
		}

		if (bestIdx > pos) {
			nodes.push({ type: "text", text: line.slice(pos, bestIdx) });
		}
		nodes.push(bestToken.node);
		pos = bestIdx + bestToken.token.length;
	}

	return nodes;
}

/** Build a TipTap JSON document from marker-form `text`, active `pastes`, and optional inline `files`. */
export function buildComposerDoc(
	text: string,
	pastes: readonly Paste[],
	files: readonly FileAttachment[] = [],
): JSONContent {
	const tokens: InlineToken[] = [
		...pastes.map((p) => ({
			token: p.marker,
			node: {
				type: "pasteTag",
				attrs: { id: p.id, text: p.text, marker: p.marker } satisfies ComposerPasteAttr,
			},
		})),
		...files
			.filter((f) => f.status === "ready" && f.ref.length > 0)
			.map((f) => ({
				token: fileReference(f.ref, f.isDir),
				node: {
					type: "fileTag",
					attrs: {
						id: f.id,
						name: f.name,
						ref: f.ref,
						openPath: f.openPath,
						isDir: f.isDir,
						source: f.source,
					} satisfies ComposerFileAttr,
				},
			})),
	];

	const lines = text.split("\n");
	const content: JSONContent[] = lines.map((line) => {
		const inlineNodes = tokenizeLine(line, tokens);
		return inlineNodes.length > 0 ? { type: "paragraph", content: inlineNodes } : { type: "paragraph" };
	});

	return { type: "doc", content };
}

export interface SerializedComposerDoc {
	text: string;
	expanded: string;
	pastes: Paste[];
	files: FileAttachment[];
}

/** Serialize a TipTap JSON document into marker-form text, expanded prompt text, pastes, and inline files. */
export function serializeComposerDoc(doc: JSONContent): SerializedComposerDoc {
	const paragraphs = doc.content ?? [];
	const textLines: string[] = [];
	const expandedLines: string[] = [];
	const pastes: Paste[] = [];
	const seenPasteIds = new Set<number>();
	const files: FileAttachment[] = [];
	const seenFileIds = new Set<string>();

	for (const para of paragraphs) {
		let lineText = "";
		let lineExpanded = "";

		for (const node of para.content ?? []) {
			if (node.type === "text") {
				const value = node.text ?? "";
				lineText += value;
				lineExpanded += value;
			} else if (node.type === "pasteTag" && node.attrs) {
				const attrs = node.attrs as Partial<ComposerPasteAttr>;
				const marker = String(attrs.marker ?? "");
				const body = String(attrs.text ?? "");
				const id = Number(attrs.id ?? 0);
				lineText += marker;
				lineExpanded += body;
				if (!seenPasteIds.has(id)) {
					seenPasteIds.add(id);
					pastes.push({ id, text: body, marker });
				}
			} else if (node.type === "fileTag" && node.attrs) {
				const attrs = node.attrs as Partial<ComposerFileAttr>;
				const ref = String(attrs.ref ?? "");
				const isDir = Boolean(attrs.isDir);
				const refText = fileReference(ref, isDir);
				lineText += refText;
				lineExpanded += refText;
				const id = String(attrs.id ?? "");
				if (id && !seenFileIds.has(id)) {
					seenFileIds.add(id);
					files.push({
						id,
						name: String(attrs.name ?? ""),
						ref,
						openPath: String(attrs.openPath ?? ref),
						isDir,
						source: attrs.source === "upload" ? "upload" : "workspace",
						status: "ready",
					});
				}
			}
		}

		textLines.push(lineText);
		expandedLines.push(lineExpanded);
	}

	return {
		text: textLines.join("\n"),
		expanded: expandedLines.join("\n"),
		pastes,
		files,
	};
}

/**
 * Extract the marker-form plain text and the character offset corresponding to ProseMirror's `selectionFrom`,
 * so slash-command completion works identically to a plain textarea.
 */
export function getPlainTextAndCursor(doc: ProseMirrorNode, selectionFrom: number): { text: string; cursor: number } {
	let text = "";
	let cursor: number | null = null;
	let pos = 0;

	doc.forEach((para, _offset, index) => {
		if (index > 0) {
			if (cursor === null && selectionFrom <= pos) {
				cursor = text.length;
			}
			text += "\n";
		}

		const contentStart = pos + 1;
		if (cursor === null && selectionFrom <= contentStart) {
			cursor = text.length;
		}

		let childPos = contentStart;
		para.forEach((child) => {
			let piece = "";
			if (child.isText) {
				piece = child.text ?? "";
				if (cursor === null && selectionFrom <= childPos + child.nodeSize) {
					cursor = text.length + Math.max(0, selectionFrom - childPos);
				}
			} else if (child.type.name === "pasteTag") {
				piece = String(child.attrs.marker ?? "");
				if (cursor === null && selectionFrom <= childPos) {
					cursor = text.length;
				}
			} else if (child.type.name === "fileTag") {
				piece = fileReference(String(child.attrs.ref ?? ""), Boolean(child.attrs.isDir));
				if (cursor === null && selectionFrom <= childPos) {
					cursor = text.length;
				}
			}

			text += piece;
			childPos += child.nodeSize;
		});

		if (cursor === null && selectionFrom <= pos + para.nodeSize) {
			cursor = text.length;
		}

		pos += para.nodeSize;
	});

	return { text, cursor: cursor ?? text.length };
}
