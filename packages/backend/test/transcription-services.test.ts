import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isValidHttpUrl, TranscriptionKeyStore } from "../src/transcription-services.ts";

const dirs: string[] = [];
function tempHome(): string {
	const dir = mkdtempSync(join(tmpdir(), "argon-stt-keys-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("TranscriptionKeyStore", () => {
	it("stores, resolves, falls back to env, and deletes keys with 0600 permissions", async () => {
		const home = tempHome();
		const store = new TranscriptionKeyStore(home, { GROQ_API_KEY: "env-groq" });

		expect(store.resolve("siliconflow")).toBeUndefined();
		expect(store.resolve("groq")).toEqual({ key: "env-groq", source: "env" });

		await store.set("siliconflow", "  sf-key-123  ");
		expect(store.resolve("siliconflow")).toEqual({ key: "sf-key-123", source: "stored" });
		expect(statSync(join(home, "transcription-keys.json")).mode & 0o777).toBe(0o600);

		await store.set("siliconflow", null);
		expect(store.resolve("siliconflow")).toBeUndefined();
	});

	it("lists standalone services and computes custom configured state", async () => {
		const home = tempHome();
		const store = new TranscriptionKeyStore(home, {});
		await store.set("zhipu", "zhipu-key");

		const list = store.list({ baseUrl: "http://127.0.0.1:8000/v1", model: "whisper-1" });
		expect(list.find((s) => s.id === "zhipu")).toMatchObject({
			configured: true,
			keySource: "stored",
		});
		expect(list.find((s) => s.id === "siliconflow")).toMatchObject({
			configured: false,
		});
		expect(list.find((s) => s.id === "custom")).toMatchObject({
			configured: true,
			keyOptional: true,
		});

		const incomplete = store.list({ baseUrl: "http://127.0.0.1:8000/v1" });
		expect(incomplete.find((s) => s.id === "custom")?.configured).toBe(false);
	});

	it("validates HTTP URLs and reports provider length limits", async () => {
		const store = new TranscriptionKeyStore(tempHome(), {});
		expect(store.list().find((s) => s.id === "zhipu")?.maxSeconds).toBe(30);
		expect(store.list().find((s) => s.id === "groq")?.maxSeconds).toBeUndefined();
		expect(isValidHttpUrl("https://api.siliconflow.cn/v1")).toBe(true);
		expect(isValidHttpUrl("http://127.0.0.1:8000/v1")).toBe(true);
		expect(isValidHttpUrl("ftp://example.com")).toBe(false);
		expect(isValidHttpUrl("not-a-url")).toBe(false);
	});
});
