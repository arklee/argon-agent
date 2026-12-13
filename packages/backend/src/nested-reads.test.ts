import { expect, it } from "vitest";
import { encodeNestedReads, NESTED_READS_ENTRY, NestedReadIndex } from "./nested-reads.ts";

it("limits snapshots in UTF-8 bytes without charging references or splitting characters", () => {
	const reads = Array.from({ length: 8 }, (_, i) => ({ id: String(i), output: "汉🙂".repeat(10_000) }));
	const records = encodeNestedReads("prefix abc", [...reads, { id: "ref", output: "abc" }]);
	expect(records.at(-1)).toEqual({ id: "ref", start: 7, length: 3 });
	let total = 0;
	for (const record of records) {
		if (!("text" in record)) continue;
		expect(record.text).toContain("[Read snapshot truncated]");
		expect(record.text).not.toContain("�");
		expect(Buffer.byteLength(record.text)).toBeLessThanOrEqual(8 * 1024);
		total += Buffer.byteLength(record.text);
	}
	expect(total).toBeGreaterThan(31 * 1024);
	expect(total).toBeLessThanOrEqual(32 * 1024);
});

it("cuts a long snapshot at a line end", () => {
	const line = "const value = 1;\n";
	const [record] = encodeNestedReads("", [{ id: "r", output: line.repeat(2000) }]);
	expect(record && "text" in record ? record.text : "").toMatch(
		/^(const value = 1;\n)*const value = 1;\n…\n\[Read snapshot truncated\]$/,
	);
});

it("still restores snapshots written under the earlier 50 KiB budget", () => {
	const index = new NestedReadIndex();
	const text = "x".repeat(40 * 1024);
	index.add({
		type: "custom",
		customType: NESTED_READS_ENTRY,
		id: "meta",
		timestamp: "",
		parentId: "entry",
		data: { messageEntryId: "entry", toolCallId: "p", reads: [{ id: "p/1", text }] },
	});
	expect(index.resolve("entry", "p", "")?.get("p/1")).toBe(text);
});

it("isolates repeated call ids by message entry and rejects invalid ranges", () => {
	const index = new NestedReadIndex();
	index.add({
		type: "custom",
		customType: NESTED_READS_ENTRY,
		id: "meta",
		timestamp: "",
		parentId: "entry",
		data: {
			messageEntryId: "entry",
			toolCallId: "p",
			reads: [
				null,
				{ id: "p/1", start: 1, length: 3 },
				{ id: "p/2", start: -1, length: 1 },
				{ id: "p/3", start: 1, length: 2 },
			],
		},
	});
	expect(index.resolve("branch", "p", "abc")).toBeUndefined();
	expect(index.resolve("entry", "q", "abc")).toBeUndefined();
	expect(index.resolve("entry", "p", "abc")).toEqual(new Map([["p/3", "bc"]]));
});
