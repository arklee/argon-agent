import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const NESTED_READS_ENTRY = "argon.nested_reads";
// The transcript only needs the head of a file; nobody reads a whole file back in a tool row.
const MAX_SNAPSHOT_BYTES = 8 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024;
// Sessions written with earlier, larger budgets must still restore. These caps only reject corrupt data.
const MAX_STORED_SNAPSHOT_BYTES = 50 * 1024;
const MAX_STORED_TOTAL_BYTES = 256 * 1024;
const TRUNCATED = "\n…\n[Read snapshot truncated]";
const TRUNCATED_BYTES = Buffer.byteLength(TRUNCATED);

// Offsets are UTF-16 indices in toolResultOutput(message).output, not in the JSONL file.
type ReadRecord = { id: string } & ({ start: number; length: number } | { text: string });
interface ReadMetadata {
	messageEntryId: string;
	toolCallId: string;
	reads: ReadRecord[];
}

/** Never infer correspondence from output order. A script may reorder, filter or discard any read. */
export function encodeNestedReads(parent: string, reads: readonly { id: string; output: string }[]): ReadRecord[] {
	const records: ReadRecord[] = [];
	let remaining = MAX_TOTAL_BYTES;
	for (const { id, output } of reads) {
		if (!output) continue;
		const start = parent.indexOf(output);
		if (start >= 0) {
			records.push({ id, start, length: output.length });
			continue;
		}
		const limit = Math.min(remaining, MAX_SNAPSHOT_BYTES);
		let text = output;
		if (Buffer.byteLength(text) > limit) {
			if (limit <= TRUNCATED_BYTES) continue;
			// Buffer.write stops before a partial UTF-8 character.
			const prefix = Buffer.alloc(limit - TRUNCATED_BYTES);
			const written = prefix.write(text);
			if (!written) continue;
			let head = prefix.toString("utf8", 0, written);
			// End on a whole line so the highlighted head never shows a cut-off token.
			const lineEnd = head.lastIndexOf("\n");
			if (lineEnd > 0) head = head.slice(0, lineEnd);
			text = head + TRUNCATED;
		}
		remaining -= Buffer.byteLength(text);
		records.push({ id, text });
	}
	return records;
}

/** Index by the exact result entry, not just a model-supplied call id that may recur in another branch. */
export class NestedReadIndex {
	private readonly entries = new Map<string, ReadMetadata>();

	add(entry: SessionEntry): void {
		if (entry.type !== "custom" || entry.customType !== NESTED_READS_ENTRY) return;
		const data = entry.data as ReadMetadata | undefined;
		if (typeof data?.messageEntryId === "string" && Array.isArray(data.reads))
			this.entries.set(data.messageEntryId, data);
	}

	resolve(entryId: string, toolCallId: string, parent: string): Map<string, string> | undefined {
		const data = this.entries.get(entryId);
		if (!data || data.toolCallId !== toolCallId) return;
		const outputs = new Map<string, string>();
		let remaining = MAX_STORED_TOTAL_BYTES;
		for (const record of data.reads) {
			if (typeof record?.id !== "string") continue;
			if ("text" in record) {
				if (typeof record.text !== "string") continue;
				const size = Buffer.byteLength(record.text);
				if (size > Math.min(MAX_STORED_SNAPSHOT_BYTES, remaining)) continue;
				remaining -= size;
				outputs.set(record.id, record.text);
			} else {
				const { start, length } = record;
				if (
					Number.isInteger(start) &&
					Number.isInteger(length) &&
					start >= 0 &&
					length > 0 &&
					start + length <= parent.length
				)
					outputs.set(record.id, parent.slice(start, start + length));
			}
		}
		return outputs;
	}
}
