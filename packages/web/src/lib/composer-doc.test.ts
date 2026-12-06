import { describe, expect, it } from "vitest";
import { buildComposerDoc, serializeComposerDoc } from "@/lib/composer-doc";
import type { FileAttachment } from "@/lib/file-attachments";
import type { Paste } from "@/lib/pastes";

describe("composer-doc", () => {
	it("round-trips plain multi-line text", () => {
		const doc = buildComposerDoc("hello\n\nworld", []);
		expect(doc).toEqual({
			type: "doc",
			content: [
				{ type: "paragraph", content: [{ type: "text", text: "hello" }] },
				{ type: "paragraph" },
				{ type: "paragraph", content: [{ type: "text", text: "world" }] },
			],
		});
		expect(serializeComposerDoc(doc)).toEqual({
			text: "hello\n\nworld",
			expanded: "hello\n\nworld",
			pastes: [],
			files: [],
		});
	});

	it("round-trips paste tags and expands them for sending", () => {
		const pastes: Paste[] = [
			{ id: 1, text: "line 1\nline 2", marker: "[paste #1 +2 lines]" },
			{ id: 2, text: "long body", marker: "[paste #2 9 chars]" },
		];
		const doc = buildComposerDoc("check [paste #1 +2 lines]\nand [paste #2 9 chars]!", pastes);
		expect(serializeComposerDoc(doc)).toEqual({
			text: "check [paste #1 +2 lines]\nand [paste #2 9 chars]!",
			expanded: "check line 1\nline 2\nand long body!",
			pastes,
			files: [],
		});
	});

	it("round-trips inline file tags mixed with text and paste tags", () => {
		const pastes: Paste[] = [{ id: 1, text: "AAA\nBBB", marker: "[paste #1 +2 lines]" }];
		const files: FileAttachment[] = [
			{
				id: "f1",
				name: "app.ts",
				ref: "src/app.ts",
				openPath: "src/app.ts",
				isDir: false,
				source: "workspace",
				status: "ready",
			},
			{
				id: "f2",
				name: "my file.ts",
				ref: "dir/my file.ts",
				openPath: "dir/my file.ts",
				isDir: false,
				source: "upload",
				status: "ready",
			},
		];
		const text = 'compare @src/app.ts with @"dir/my file.ts" using [paste #1 +2 lines]';
		const doc = buildComposerDoc(text, pastes, files);
		expect(serializeComposerDoc(doc)).toEqual({
			text,
			expanded: 'compare @src/app.ts with @"dir/my file.ts" using AAA\nBBB',
			pastes,
			files,
		});
	});
});
