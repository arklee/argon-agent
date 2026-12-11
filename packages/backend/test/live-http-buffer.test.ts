import { describe, expect, it } from "vitest";
import { LiveHttpBuffer } from "../src/live-http-buffer.ts";

describe("LiveHttpBuffer", () => {
	it("sanitizes sensitive keys, binary strings, and headers", () => {
		const buf = new LiveHttpBuffer(5, 10_000);
		buf.recordRequest({
			model: "claude-sonnet",
			api_key: "secret-123",
			image: `data:image/png;base64,${"A".repeat(400)}`,
		});
		buf.recordResponse(200, {
			"content-type": "application/json",
			authorization: "Bearer xyz",
			"x-api-key": "key-456",
		});
		buf.commitToEntry("e1");

		expect(buf.has("e1")).toBe(true);
		const ex = buf.get("e1");
		expect(ex?.status).toBe(200);
		expect(ex?.responseHeaders?.authorization).toBe("[REDACTED]");
		expect(ex?.responseHeaders?.["x-api-key"]).toBe("[REDACTED]");
		expect(ex?.responseHeaders?.["content-type"]).toBe("application/json");
		expect(ex?.payloadJson).toContain("[REDACTED]");
		expect(ex?.payloadJson).toContain("[binary/image omitted:");
	});

	it("evicts oldest entries past maxEntries and truncates oversized payloads", () => {
		const buf = new LiveHttpBuffer(2, 60);
		buf.recordRequest({ text: "x".repeat(200) });
		buf.commitToEntry("e1");
		buf.recordRequest({ ok: true });
		buf.commitToEntry("e2");
		buf.recordRequest({ ok: true });
		buf.commitToEntry("e3");

		expect(buf.has("e1")).toBe(false);
		expect(buf.has("e2")).toBe(true);
		expect(buf.has("e3")).toBe(true);

		buf.recordRequest({ text: "y".repeat(200) });
		buf.commitToEntry("e4");
		const ex4 = buf.get("e4");
		expect(ex4?.truncated).toBe(true);
		expect(ex4?.payloadJson).toContain("[truncated]");

		buf.clear();
		expect(buf.has("e3")).toBe(false);
		expect(buf.get("e4")).toBeNull();
	});

	it("keeps schema objects under sensitive-looking keys", () => {
		const buf = new LiveHttpBuffer();
		buf.recordRequest({
			tools: [{ parameters: { properties: { password: { type: "string" }, token: { type: "string" } } } }],
			password: "hunter2",
		});
		buf.commitToEntry("e1");
		const parsed = JSON.parse(buf.get("e1")?.payloadJson ?? "{}");
		expect(parsed.tools[0].parameters.properties.password).toEqual({ type: "string" });
		expect(parsed.tools[0].parameters.properties.token).toEqual({ type: "string" });
		expect(parsed.password).toBe("[REDACTED]");
	});
});
