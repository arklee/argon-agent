import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerFrame } from "@argon/shared";
import { expect, it } from "vitest";
import type { WebSocket } from "ws";
import { ChunkedUploads } from "./chunked-upload.ts";
import type { BackendConfig } from "./config.ts";
import type { SessionRegistry } from "./registry.ts";
import { Connection, createHandlers } from "./server.ts";
import { TerminalManager } from "./terminals.ts";

it("routes terminal subscriptions per connection and keeps PTYs alive after disconnect", async () => {
	const home = mkdtempSync(join(tmpdir(), "argon-terminal-conn-"));
	let data = (_data: string) => {};
	let exit = (_event: { exitCode: number }) => {};
	const manager = new TerminalManager(home, () => ({
		process: "sh",
		write() {},
		resize() {},
		kill() {
			exit({ exitCode: 0 });
		},
		onData(listener) {
			data = listener;
			return { dispose() {} };
		},
		onExit(listener) {
			exit = listener;
			return { dispose() {} };
		},
	}));
	const registry = { onGlobalEvent: () => () => {} } as unknown as SessionRegistry;
	const config = { argonHome: home } as BackendConfig;
	const handlers = createHandlers(registry, config, new ChunkedUploads(home), manager);
	const frames: ServerFrame[][] = [[], []];
	const connections = frames.map((received, index) => {
		const conn = new Connection(
			{
				readyState: 1,
				OPEN: 1,
				bufferedAmount: 0,
				send(text: string) {
					received.push(JSON.parse(text));
				},
			} as unknown as WebSocket,
			index,
			registry,
			manager,
		);
		conn.onAuthenticated();
		return conn;
	});
	const a = connections[0]!;
	const b = connections[1]!;
	try {
		const info = await handlers["terminal.create"]({ cwd: home, cols: 80, rows: 24 }, a);
		const params = { terminalId: info.terminalId };
		expect(frames.every((received) => received[0]?.kind === "global_event")).toBe(true);
		data("before");
		expect(await handlers["terminal.attach"](params, a)).toMatchObject({ data: "before", seq: 6 });
		data("after");
		manager.attach(info.terminalId, 6); // Force coalesced output to subscribers.
		expect(frames[0]!.filter((f) => f.kind === "terminal_event")).toHaveLength(1);
		expect(frames[1]!.filter((f) => f.kind === "terminal_event")).toHaveLength(0);
		expect(await handlers["terminal.attach"]({ ...params, sinceSeq: 6 }, b)).toMatchObject({
			data: "after",
			seq: 11,
			reset: false,
		});
		await handlers["terminal.detach"](params, a);
		a.dispose();
		expect(manager.list()[0]?.status).toBe("running");
		data("tail");
		exit({ exitCode: 0 });
		expect(frames[0]!.filter((f) => f.kind === "terminal_event")).toHaveLength(1);
		expect(frames[1]!.filter((f) => f.kind === "terminal_event").map((f) => f.event.type)).toEqual(["output", "exit"]);
		b.dispose();
		expect(b.attachedTerminals.size).toBe(0);
	} finally {
		a.dispose();
		b.dispose();
		await manager.dispose();
		rmSync(home, { recursive: true, force: true });
	}
});
