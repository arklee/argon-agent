import { describe, expect, it, vi } from "vitest";
import type { SessionRegistry } from "../src/registry.ts";
import { createHandlers } from "../src/server.ts";

describe("extensions.call RPC", () => {
	it("dispatches calls and rejects read-only and unknown sessions", async () => {
		const callExtension = vi.fn(async (_namespace: string, _method: string, params: unknown) => params);
		const registry = {
			require(id: string) {
				if (id === "missing") throw new Error("Session not found");
				return { isReadOnly: id === "readonly", callExtension };
			},
		} as unknown as SessionRegistry;
		const handler = createHandlers(registry, {} as never, {} as never)["extensions.call"];
		const params = { sessionId: "writable", namespace: "test", method: "get", params: { value: 1 } };
		expect(await handler(params, {} as never)).toEqual({ result: { value: 1 } });
		await expect(handler({ ...params, sessionId: "readonly" }, {} as never)).rejects.toThrow("read-only");
		await expect(handler({ ...params, sessionId: "missing" }, {} as never)).rejects.toThrow("Session not found");
		expect(callExtension).toHaveBeenCalledTimes(1);
	});
});
