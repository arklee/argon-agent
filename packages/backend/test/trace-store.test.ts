import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionTreeNode as PiSessionTreeNode, SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { projectSessionTree } from "../src/session-tree.ts";
import { extractTraceFromCapture, SessionTraceStore, sanitizeHeaders, sanitizePayload } from "../src/trace-store.ts";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("trace-store", () => {
	it("redacts sensitive keys, strips large base64 blobs, and truncates huge payloads", () => {
		const hugeBlob = "A".repeat(2048);
		const { json, truncated } = sanitizePayload({
			apiKey: "sk-secret-123",
			max_tokens: 4096,
			messages: [
				{
					role: "user",
					content: [{ type: "image", data: hugeBlob }],
				},
			],
		});
		expect(truncated).toBe(false);
		expect(json).toContain('"[REDACTED]"');
		expect(json).toContain("4096");
		expect(json).toContain("[binary/image omitted: 2048 chars]");
		expect(json).not.toContain("sk-secret-123");

		const big = sanitizePayload({ text: "x y z ".repeat(120_000) });
		expect(big.truncated).toBe(true);
		expect(big.json.length).toBe(512_000);
	});

	it("redacts sensitive response headers", () => {
		expect(
			sanitizeHeaders({
				"content-type": "application/json",
				Authorization: "Bearer secret",
				"Set-Cookie": "sid=123",
				"x-request-id": "req-1",
			}),
		).toEqual({
			"content-type": "application/json",
			"x-request-id": "req-1",
		});
	});

	it("extracts system prompt, OpenAI & Anthropic tools, new-message deltas, and breakdown", () => {
		const trace = extractTraceFromCapture(
			"entry-2",
			{
				timestamp: 1234,
				status: 200,
				responseHeaders: { "x-request-id": "r2", authorization: "secret" },
				contextMessages: [
					{ role: "system", content: "You are Argon." },
					{ role: "user", content: "Old question" },
					{ role: "assistant", content: [{ type: "text", text: "Old answer" }] },
					{ role: "user", content: "New question" },
				],
				payload: {
					model: "gpt-5",
					tools: [
						{ type: "function", function: { name: "read", description: "Read file", parameters: { type: "object" } } },
						{ name: "bash", description: "Run shell", input_schema: { type: "object" } },
					],
				},
			},
			2,
			{
				provider: "openai",
				model: "gpt-5",
				usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 0, totalTokens: 170, costTotal: 0.01 },
			},
		);

		expect(trace.systemPrompt).toBe("You are Argon.");
		expect(trace.tools.map((t) => t.name)).toEqual(["read", "bash"]);
		expect(trace.tools.map((t) => t.parametersJson)).toEqual([
			JSON.stringify({ type: "object" }, null, 2),
			JSON.stringify({ type: "object" }, null, 2),
		]);
		expect(trace.contextMessages).toHaveLength(3);
		expect(trace.contextMessages.map((m) => m.isNew)).toEqual([false, false, true]);
		expect(trace.breakdown.systemChars).toBe("You are Argon.".length);
		expect(trace.breakdown.historyChars).toBe("Old question".length + "Old answer".length);
		expect(trace.breakdown.newMessagesChars).toBe("New question".length);
		expect(trace.breakdown.toolsChars).toBeGreaterThan(0);
		expect(trace.responseHeaders).toEqual({ "x-request-id": "r2" });
	});

	it("extracts Responses and Google schemas, caps them, and omits absent schemas", () => {
		const schema = { description: "long ".repeat(4000) };
		const trace = extractTraceFromCapture(
			"a",
			{
				payload: {
					tools: [
						{ type: "function", name: "responses", parameters: schema },
						{
							functionDeclarations: [
								{ name: "google", parameters: { type: "OBJECT" } },
								{ name: "googleJson", parametersJsonSchema: { type: "object" } },
								{ name: "absent" },
							],
						},
					],
				},
			},
			0,
		);
		expect(trace.tools[0]?.parametersJson).toBe(`${JSON.stringify(schema, null, 2).slice(0, 16000)}\n… [truncated]`);
		expect(trace.tools[1]?.parametersJson).toBe(JSON.stringify({ type: "OBJECT" }, null, 2));
		expect(trace.tools[2]?.parametersJson).toBe(JSON.stringify({ type: "object" }, null, 2));
		expect(trace.tools[3]).not.toHaveProperty("parametersJson");
	});

	it("reads Codex Responses tools sent as additional_tools input items", () => {
		const trace = extractTraceFromCapture(
			"a",
			{
				payload: {
					input: [
						{
							type: "additional_tools",
							role: "developer",
							tools: [{ type: "function", name: "read", description: "Read a file", parameters: { type: "object" } }],
						},
						{ role: "user", content: [{ type: "input_text", text: "hi" }] },
					],
				},
			},
			0,
		);
		expect(trace.tools.map((tool) => tool.name)).toEqual(["read"]);
		expect(trace.tools[0]?.description).toBe("Read a file");
		expect(trace.breakdown.toolsChars).toBeGreaterThan(0);
	});

	it("persists and reloads traces from sidecar JSONL files", async () => {
		const dir = mkdtempSync(join(tmpdir(), "argon-trace-"));
		tempDirs.push(dir);
		const file = join(dir, "session-1.jsonl");

		const writer = new SessionTraceStore(file);
		const trace = extractTraceFromCapture(
			"a1",
			{ contextMessages: [{ role: "user", content: "hi" }], payload: { model: "m1" }, status: 200 },
			0,
		);
		writer.record(trace);
		await writer.flush();

		const reader = new SessionTraceStore(file);
		expect(reader.has("a1")).toBe(true);
		expect([...reader.tracedIds()]).toEqual(["a1"]);
		expect(reader.get("a1")).toEqual(trace);
		expect(reader.get("missing")).toBeNull();
	});

	it("marks llm_call steps with hasTrace when present in tracedEntryIds", () => {
		const roots: PiSessionTreeNode[] = [
			{
				entry: {
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: "2026-01-01T00:00:01Z",
					message: { role: "user", content: "hi", timestamp: 1 },
				} as SessionEntry,
				children: [
					{
						entry: {
							type: "message",
							id: "a1",
							parentId: "u1",
							timestamp: "2026-01-01T00:00:02Z",
							message: {
								role: "assistant",
								provider: "openai",
								model: "gpt-5",
								stopReason: "stop",
								content: [{ type: "text", text: "hello" }],
								timestamp: 2,
							},
						} as SessionEntry,
						children: [],
					},
				],
			},
		];

		const projected = projectSessionTree(roots, "a1", "s1", new Set(["a1"]));
		expect(projected.nodes[0]?.steps.find((s) => s.entryId === "a1")?.hasTrace).toBe(true);
	});
});
