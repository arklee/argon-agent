import type { SessionEvent } from "@argon/shared";
import { describe, expect, it } from "vitest";
import { InteractionBroker } from "../src/interactions.ts";
import { createUIBridge, stripAnsi } from "../src/ui-bridge.ts";

describe("stripAnsi", () => {
	it("removes CSI colors while retaining surrounding text and whitespace", () => {
		expect(stripAnsi("before \x1b[31mred\x1b[0m \x1b[1;38;2;1;2;3mbold\x1b[0m\nafter")).toBe("before red bold\nafter");
	});

	it.each(["\x07", "\x1b\\"])("removes OSC 8 hyperlinks terminated by %j and retains their labels", (end) => {
		expect(stripAnsi(`see \x1b]8;;https://example.com${end}link text\x1b]8;;${end} here`)).toBe("see link text here");
	});

	it("preserves plain Unicode text", () => {
		expect(stripAnsi("你好 👋\n\tplain text")).toBe("你好 👋\n\tplain text");
	});
});

describe("editor text", () => {
	it("tracks sets, inserts and client reports without echoing reports", () => {
		const events: SessionEvent[] = [];
		const broker = new InteractionBroker({ onRequested() {}, onResolved() {} });
		const ui = createUIBridge(broker, (event) => events.push(event));
		expect(ui.getEditorText()).toBe("");
		ui.setEditorText("你好\nworld");
		expect(ui.getEditorText()).toBe("你好\nworld");
		ui.pasteToEditor("!");
		expect(ui.getEditorText()).toBe("你好\nworld!");
		expect(events).toEqual([
			{ type: "editor_text", op: "set", text: "你好\nworld" },
			{ type: "editor_text", op: "insert", text: "!" },
		]);
		ui.setReportedEditorText("你好!\nworld");
		expect(ui.getEditorText()).toBe("你好!\nworld");
		expect(events).toHaveLength(2);
		ui.pasteToEditor(" more");
		expect(ui.getEditorText()).toBe("你好!\nworld more");
		ui.setEditorText("");
		expect(ui.getEditorText()).toBe("");
		expect(events.at(-1)).toEqual({ type: "editor_text", op: "set", text: "" });
		ui.setReportedEditorText("typed");
		ui.setReportedEditorText("");
		expect(ui.getEditorText()).toBe("");
		expect(events).toHaveLength(4);
		ui.disposeWidgets();
	});

	it("keeps drafts isolated between session bridges", () => {
		const broker = new InteractionBroker({ onRequested() {}, onResolved() {} });
		const first = createUIBridge(broker, () => {});
		const second = createUIBridge(broker, () => {});
		first.setEditorText("first");
		second.setReportedEditorText("second");
		first.pasteToEditor("!");
		expect(first.getEditorText()).toBe("first!");
		expect(second.getEditorText()).toBe("second");
	});
});
