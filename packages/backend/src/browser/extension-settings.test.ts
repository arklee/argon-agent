import type { BrowserSettings } from "@argon/shared";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	instances: [] as { close: ReturnType<typeof vi.fn>; tabs: ReturnType<typeof vi.fn>; options: unknown }[],
}));
vi.mock("./controller.ts", () => ({
	BrowserController: class {
		close = vi.fn(async () => {});
		tabs = vi.fn(async () => []);
		drainEvents = vi.fn(async () => [] as string[]);
		constructor(public options: unknown) {
			mocks.instances.push(this);
		}
	},
}));

import { createBrowserExtension } from "./extension.ts";

function setup() {
	let settings: BrowserSettings | undefined;
	let execute!: (id: string, params: { action: string }) => Promise<unknown>;
	let shutdown!: () => Promise<void>;
	const api = {
		on: (_event: string, handler: typeof shutdown) => {
			shutdown = handler;
		},
		registerTool: (tool: { execute: typeof execute }) => {
			execute = tool.execute;
		},
	} as unknown as ExtensionAPI;
	const extension = createBrowserExtension("/tmp/argon-test", () => settings);
	if (typeof extension === "function") throw new Error("Expected named extension");
	extension.factory(api);
	return {
		set: (value: BrowserSettings | undefined) => {
			settings = value;
		},
		run: (action = "tabs") => execute("test", { action }),
		shutdown: () => shutdown(),
	};
}

beforeEach(() => {
	mocks.instances.length = 0;
});
describe("browser controller settings lifecycle", () => {
	it("reuses equivalent settings and replaces on each connection setting change", async () => {
		const session = setup();
		await session.run();
		session.set({ provider: "profile" });
		await session.run();
		expect(mocks.instances).toHaveLength(1);
		for (const settings of [
			{ headless: true },
			{ executablePath: "/chrome" },
			{ cdpEndpoint: "http://localhost:9223" },
			{ provider: "cdp" as const },
		]) {
			const old = mocks.instances.at(-1)!;
			session.set(settings);
			await session.run();
			expect(old.close).toHaveBeenCalledOnce();
		}
		expect(mocks.instances).toHaveLength(5);
		await session.run("close");
		expect(mocks.instances.at(-1)!.close).toHaveBeenCalledOnce();
		await session.run();
		expect(mocks.instances).toHaveLength(6);
		await session.shutdown();
		expect(mocks.instances.at(-1)!.close).toHaveBeenCalledOnce();
		await expect(session.run()).rejects.toThrow("shut down");
	});

	it("waits for active actions and old close before rebuilding", async () => {
		const session = setup();
		await session.run();
		const old = mocks.instances[0]!;
		let finish!: () => void;
		old.tabs.mockImplementationOnce(
			() =>
				new Promise<unknown[]>((resolve) => {
					finish = () => resolve([]);
				}),
		);
		const active = session.run();
		await vi.waitFor(() => expect(finish).toBeDefined());
		session.set({ headless: true });
		let closed!: () => void;
		old.close.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					closed = resolve;
				}),
		);
		const next = session.run();
		expect(old.close).not.toHaveBeenCalled();
		finish();
		await active;
		await vi.waitFor(() => expect(closed).toBeDefined());
		expect(mocks.instances).toHaveLength(1);
		closed();
		await next;
		expect(mocks.instances).toHaveLength(2);
		await session.shutdown();
	});

	it("shutdown waits for an active action without recreating a controller", async () => {
		const session = setup();
		await session.run();
		let finish!: () => void;
		const old = mocks.instances[0]!;
		old.tabs.mockImplementationOnce(
			() =>
				new Promise<unknown[]>((resolve) => {
					finish = () => resolve([]);
				}),
		);
		const active = session.run();
		await vi.waitFor(() => expect(finish).toBeDefined());
		const shutdown = session.shutdown();
		expect(old.close).not.toHaveBeenCalled();
		finish();
		await active;
		await shutdown;
		expect(old.close).toHaveBeenCalledOnce();
		expect(mocks.instances).toHaveLength(1);
	});
});
