import { describe, expect, it } from "vitest";
import {
	activePastes,
	collapseLargeBlocks,
	expandPastes,
	foldForEditing,
	isLargePaste,
	type Paste,
	rememberSentFold,
} from "./pastes";

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

describe("pastes", () => {
	it("uses pi's thresholds", () => {
		expect(isLargePaste(lines(10))).toBe(false);
		expect(isLargePaste(lines(11))).toBe(true);
		expect(isLargePaste("x".repeat(1000))).toBe(false);
		expect(isLargePaste("x".repeat(1001))).toBe(true);
	});

	it("expands markers in place and ignores removed ones", () => {
		const pastes: Paste[] = [
			{ id: 1, text: "AAA", marker: "[p1]" },
			{ id: 2, text: "BBB", marker: "[p2]" },
		];
		const text = "look: [p1] and [p2]";
		expect(expandPastes(text, pastes)).toBe("look: AAA and BBB");
		expect(activePastes("only [p2]", pastes).map((p) => p.id)).toEqual([2]);
	});

	it("does not expand marker-like text inside a pasted body", () => {
		const pastes: Paste[] = [
			{ id: 1, text: "contains [p2]", marker: "[p1]" },
			{ id: 2, text: "BBB", marker: "[p2]" },
		];
		// Markers are replaced in order; [p1]'s body brings a "[p2]" but the original one comes first.
		expect(expandPastes("[p2] then [p1]", pastes)).toBe("BBB then contains [p2]");
	});

	it("folds large paragraphs and fenced blocks of an existing message", () => {
		const big = lines(12);
		const fence = `\`\`\`ts\n${lines(4)}\n\n${lines(8)}\n\`\`\``;
		const text = `Why does this fail?\n\n${big}\n\nand this:\n${fence}\nthanks`;
		const { text: folded, pastes } = collapseLargeBlocks(text, 3);
		expect(pastes.map((p) => p.id)).toEqual([3, 4]);
		expect(pastes[0]?.text).toBe(big);
		expect(pastes[1]?.text).toBe(fence);
		expect(folded).toBe(`Why does this fail?\n\n${pastes[0]?.marker}\n\nand this:\n${pastes[1]?.marker}\nthanks`);
		expect(expandPastes(folded, pastes)).toBe(text);
	});

	it("leaves short messages alone", () => {
		expect(collapseLargeBlocks("hi\n\nthere", 1)).toEqual({ text: "hi\n\nthere", pastes: [] });
	});
});

describe("foldForEditing", () => {
	it("restores the markers a message was sent with", () => {
		const body = lines(20);
		const pastes: Paste[] = [{ id: 1, text: body, marker: "[paste #1 +20 lines]" }];
		const sent = `look at this:${body}`;
		rememberSentFold(sent, "look at this:[paste #1 +20 lines]", pastes);
		expect(foldForEditing(sent)).toEqual({ text: "look at this:[paste #1 +20 lines]", pastes });
	});

	it("falls back to folding large blocks", () => {
		const big = lines(12);
		const { pastes } = foldForEditing(`intro\n\n${big}`);
		expect(pastes.map((p) => p.text)).toEqual([big]);
	});
});
