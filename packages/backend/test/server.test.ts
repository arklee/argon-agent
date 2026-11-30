import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@argon/shared";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { loadConfig } from "../src/config.ts";
import type { SessionRegistry } from "../src/registry.ts";
import { isUpgradeAllowed, startServer } from "../src/server.ts";

describe("desktop WebSocket transport", () => {
	it("uses the bound random port for Host validation and still requires the desktop origin and token", async () => {
		const home = await mkdtemp(join(tmpdir(), "argon-server-"));
		const config = loadConfig({
			ARGON_HOME: home,
			ARGON_PORT: "0",
			ARGON_TOKEN: "test-token",
			ARGON_ALLOWED_ORIGINS: "argon://app",
		});
		const registry = { onGlobalEvent: () => () => {} } as unknown as SessionRegistry;
		const server = await startServer(registry, config);
		try {
			expect(config.port).toBeGreaterThan(0);
			expect(new URL(server.url).port).toBe(String(config.port));
			const check = (host: string, origin: string) =>
				isUpgradeAllowed({ headers: { host, origin } } as IncomingMessage, config);
			expect(check(`127.0.0.1:${config.port}`, "argon://app")).toEqual({ ok: true });
			expect(check("evil.example", "argon://app").ok).toBe(false);
			expect(check(`127.0.0.1:${config.port}`, "null").ok).toBe(false);
			expect(check(`127.0.0.1:${config.port}`, "https://evil.example").ok).toBe(false);
			for (const [token, kind] of [
				["test-token", "welcome"],
				["wrong-token", "fatal"],
			]) {
				const socket = new WebSocket(server.url, { origin: "argon://app" });
				const response = await new Promise<{ kind: string }>((resolve, reject) => {
					socket.once("error", reject);
					socket.once("open", () =>
						socket.send(
							JSON.stringify({ kind: "hello", token, protocolVersion: PROTOCOL_VERSION, clientName: "test" }),
						),
					);
					socket.once("message", (data) => resolve(JSON.parse(data.toString())));
				});
				expect(response.kind).toBe(kind);
				socket.terminate();
			}
		} finally {
			await server.close();
			await rm(home, { recursive: true, force: true });
		}
	});
});

it("negotiates ranges after authentication and answers application pings", async () => {
	const home = await mkdtemp(join(tmpdir(), "argon-negotiation-"));
	const config = loadConfig({ ARGON_HOME: home, ARGON_PORT: "0", ARGON_TOKEN: "secret" });
	const registry = {
		onGlobalEvent: () => () => {},
		withPackageResources: (action: () => Promise<unknown>) => action(),
	} as unknown as SessionRegistry;
	const server = await startServer(registry, config);
	const sockets: WebSocket[] = [];
	async function exchange(frame: unknown) {
		const socket = new WebSocket(server.url);
		sockets.push(socket);
		await new Promise<void>((resolve, reject) => {
			socket.once("open", resolve);
			socket.once("error", reject);
		});
		const response = nextFrame(socket);
		socket.send(JSON.stringify(frame));
		return { socket, frame: await response };
	}
	function nextFrame(socket: WebSocket): Promise<import("@argon/shared").ServerFrame> {
		return new Promise((resolve) => socket.once("message", (data) => resolve(JSON.parse(data.toString()))));
	}
	try {
		const hello = { kind: "hello", token: "secret", clientName: "test", protocolVersion: 2 };
		const first = await exchange({ ...hello, protocolVersion: 3, minProtocolVersion: 2 });
		expect(first.frame).toMatchObject({
			kind: "welcome",
			minProtocolVersion: 2,
			// fs.tree, git and terminal depend on the machine (git installed, PTY module loadable).
			capabilities: expect.arrayContaining([
				"heartbeat",
				"upload.chunked",
				"interaction.ask",
				"fs.tree",
				"projects.alias",
			]),
			instanceId: expect.any(String),
		});
		const second = await exchange(hello);
		expect(second.frame).toEqual(first.frame);
		const pong = nextFrame(first.socket);
		first.socket.send(JSON.stringify({ kind: "ping", nonce: "probe" }));
		expect(await pong).toEqual({ kind: "pong", nonce: "probe" });
		const invalidAlias = nextFrame(first.socket);
		first.socket.send(
			JSON.stringify({
				kind: "request",
				id: "invalid-alias",
				method: "projects.update",
				params: { cwd: home, alias: 123 },
			}),
		);
		expect(await invalidAlias).toMatchObject({
			kind: "response",
			id: "invalid-alias",
			ok: false,
			error: { code: "bad_request" },
		});
		for (const [version, upgrade] of [
			[1, "client"],
			[3, "backend"],
		] as const) {
			expect((await exchange({ ...hello, protocolVersion: version })).frame).toMatchObject({
				kind: "fatal",
				error: {
					code: "protocol_mismatch",
					mismatch: {
						backend: { version: 2, min: 2 },
						client: { version, min: version },
						upgrade,
					},
				},
			});
		}
		expect((await exchange({ ...hello, token: "wrong", protocolVersion: 99 })).frame).toMatchObject({
			kind: "fatal",
			error: { code: "unauthorized" },
		});
		expect((await exchange({ kind: "ping", nonce: "unauthenticated" })).frame).toMatchObject({
			kind: "fatal",
			error: { code: "unauthorized" },
		});
	} finally {
		for (const socket of sockets) socket.terminate();
		await server.close();
		await rm(home, { recursive: true, force: true });
	}
});
