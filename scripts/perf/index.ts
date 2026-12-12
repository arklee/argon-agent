import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readSessionSummary, SessionIndex } from "../../packages/backend/src/session-index.ts";
export async function benchIndex(root: string, count: number) {
	const dir = join(root, String(count));
	mkdirSync(dir);
	const timestamp = "2026-01-01T00:00:00Z";
	const line = (role: string) =>
		`${JSON.stringify({
			type: "message",
			timestamp,
			message: { role, timestamp: Date.parse(timestamp), content: "Synthetic message ".repeat(16) },
		})}\n`;
	const body = (line("user") + line("assistant")).repeat(4);
	for (let i = 0; i < count; i++) {
		const project = join(dir, `project${i % 10}`);
		mkdirSync(project, { recursive: true });
		writeFileSync(
			join(project, `${i}.jsonl`),
			`${JSON.stringify({ type: "session", id: String(i), cwd: "/perf", timestamp })}\n${body}`,
		);
	}
	let reads = 0;
	const samples: Record<string, number[]> = { cold: [], hot: [], changed: [] };
	for (let i = 0; i < 7; i++) {
		const index = new SessionIndex(dir, (...params) => {
			reads++;
			return readSessionSummary(...params);
		});
		for (const [key, expected] of [
			["cold", count],
			["hot", 0],
			["changed", 1],
		] as const) {
			if (key === "changed") appendFileSync(join(dir, "project0", "0.jsonl"), line("assistant"));
			reads = 0;
			const start = performance.now();
			const rows = await index.list();
			samples[key]?.push(performance.now() - start);
			assert.equal(rows.length, count);
			assert.equal(reads, expected);
		}
	}
	return samples;
}
