import { expect, it, vi } from "vitest";

vi.mock("@lydell/node-pty", () => {
	throw new Error("Native binary unavailable");
});
vi.mock("./log.ts", () => ({ log: { warn: vi.fn() } }));

it("loads lazily, caches native load failure and logs it only once", async () => {
	const { log } = await import("./log.ts");
	const { loadTerminalSpawn } = await import("./terminals.ts");
	expect(log.warn).not.toHaveBeenCalled();
	expect(await loadTerminalSpawn()).toBeUndefined();
	expect(await loadTerminalSpawn()).toBeUndefined();
	expect(log.warn).toHaveBeenCalledTimes(1);
});
