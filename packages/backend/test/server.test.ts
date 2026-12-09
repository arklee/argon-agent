import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION } from "@argon/shared";
import { describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { loadConfig } from "../src/config.ts";
import type { SessionRegistry } from "../src/registry.ts";
import { Connection, createHandlers, isUpgradeAllowed, startServer } from "../src/server.ts";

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
	const registry = { onGlobalEvent: () => () => {} } as unknown as SessionRegistry;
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
		const hello = { kind: "hello", token: "secret", clientName: "test", protocolVersion: PROTOCOL_VERSION };
		const first = await exchange({
			...hello,
			protocolVersion: PROTOCOL_VERSION + 1,
			minProtocolVersion: MIN_PROTOCOL_VERSION,
		});
		expect(first.frame).toMatchObject({
			kind: "welcome",
			minProtocolVersion: MIN_PROTOCOL_VERSION,
			// fs.tree, git and terminal depend on the machine (git installed, PTY module loadable).
			capabilities: expect.arrayContaining([
				"heartbeat",
				"upload.chunked",
				"interaction.ask",
				"editor.text",
				"audio.transcribe",
				"audio.transcribe.services",
				"fs.tree",
				"fs.listDir.includeHidden",
			]),
			instanceId: expect.any(String),
		});
		const second = await exchange(hello);
		expect(second.frame).toEqual(first.frame);
		const pong = nextFrame(first.socket);
		first.socket.send(JSON.stringify({ kind: "ping", nonce: "probe" }));
		expect(await pong).toEqual({ kind: "pong", nonce: "probe" });
		for (const [version, upgrade] of [
			[MIN_PROTOCOL_VERSION - 1, "client"],
			[PROTOCOL_VERSION + 1, "backend"],
		] as const) {
			expect((await exchange({ ...hello, protocolVersion: version })).frame).toMatchObject({
				kind: "fatal",
				error: {
					code: "protocol_mismatch",
					mismatch: {
						backend: { version: PROTOCOL_VERSION, min: MIN_PROTOCOL_VERSION },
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

it.each(["started", "queued"] as const)(
	"saves defaults only for the first successful prompt: %s",
	async (disposition) => {
		const entries: { type: string; message?: { role: string } }[] = [];
		const session = {
			isReadOnly: false,
			hasUserMessage: () => entries.some((entry) => entry.type === "message" && entry.message?.role === "user"),
			prompt: vi.fn(async () => {
				entries.push({ type: "message", message: { role: "user" } });
				return disposition;
			}),
		};
		const saveProjectDefaults = vi.fn();
		const registry = { require: () => session, saveProjectDefaults } as unknown as SessionRegistry;
		const handler = createHandlers(registry, {} as never, {} as never)["sessions.prompt"];
		const params = { sessionId: "s", clientMessageId: "first", text: "hello" };
		expect(await handler(params, {} as never)).toEqual({ disposition });
		expect(saveProjectDefaults).toHaveBeenCalledWith(session);
		// An idempotent retry and a second message both see the persisted user entry.
		await handler(params, {} as never);
		await handler({ ...params, clientMessageId: "second" }, {} as never);
		expect(saveProjectDefaults).toHaveBeenCalledOnce();
	},
);

it("does not save defaults for handled/failed prompts, edits or read-only sessions", async () => {
	const session = {
		isReadOnly: false,
		hasUserMessage: () => false,
		prompt: vi.fn().mockResolvedValue("handled"),
		editMessage: vi.fn().mockResolvedValue("started"),
	};
	const saveProjectDefaults = vi.fn();
	const registry = { require: () => session, saveProjectDefaults } as unknown as SessionRegistry;
	const handlers = createHandlers(registry, {} as never, {} as never);
	const params = { sessionId: "s", clientMessageId: "first", text: "hello", itemId: "entry" };
	await handlers["sessions.prompt"](params, {} as never);
	session.prompt.mockRejectedValueOnce(new Error("failed"));
	await expect(handlers["sessions.prompt"](params, {} as never)).rejects.toThrow("failed");
	await handlers["sessions.editMessage"](params, {} as never);
	session.isReadOnly = true;
	await expect(handlers["sessions.prompt"](params, {} as never)).rejects.toThrow("read-only");
	expect(saveProjectDefaults).not.toHaveBeenCalled();
});

it("reports editor text to the requested session and propagates unknown-session errors", async () => {
	const setReportedEditorText = vi.fn();
	const missing = new Error("Session not found");
	const requireSession = vi.fn((sessionId: string) => {
		if (sessionId !== "s") throw missing;
		return { setReportedEditorText };
	});
	const registry = { require: requireSession } as unknown as SessionRegistry;
	const handler = createHandlers(registry, {} as never, {} as never)["sessions.reportEditorText"];
	expect(await handler({ sessionId: "s", text: "draft" }, {} as never)).toEqual({});
	expect(requireSession).toHaveBeenCalledWith("s");
	expect(setReportedEditorText).toHaveBeenCalledExactlyOnceWith("draft");
	await handler({ sessionId: "s", text: "" }, {} as never);
	expect(setReportedEditorText).toHaveBeenLastCalledWith("");
	await expect(handler({ sessionId: "missing", text: "ignored" }, {} as never)).rejects.toBe(missing);
	expect(setReportedEditorText).toHaveBeenCalledTimes(2);
});

it("routes all audio handlers through the owning connection and disposes its streams", async () => {
	const registry = {
		readSettings: () => ({ argon: { transcriptionSource: "xai" } }),
		modelRuntime: {
			getProviderAuthStatus: () => ({ configured: false }),
			getProvider: () => undefined,
			isUsingOAuth: () => false,
		},
	} as unknown as SessionRegistry;
	const conn = new Connection({} as never, 1, registry, {} as never);
	const handlers = createHandlers(
		registry,
		{ argonHome: mkdtempSync(join(tmpdir(), "argon-audio-")) } as never,
		{} as never,
	);
	const start = vi.spyOn(conn.transcription, "start").mockResolvedValue({ streamId: "stream-1" });
	const append = vi.spyOn(conn.transcription, "append").mockImplementation(() => {});
	const finish = vi.spyOn(conn.transcription, "finish").mockResolvedValue({ text: "hello" });
	const cancel = vi.spyOn(conn.transcription, "cancel").mockImplementation(() => {});
	const dispose = vi.spyOn(conn.transcription, "dispose");
	expect(await handlers["audio.transcriptionStatus"]({}, conn)).toEqual({ available: false, sources: [] });
	expect(await handlers["audio.start"]({ language: "zh" }, conn)).toEqual({ streamId: "stream-1" });
	expect(start).toHaveBeenCalledWith("zh");
	expect(await handlers["audio.append"]({ streamId: "stream-1", data: "AAA=" }, conn)).toEqual({});
	expect(append).toHaveBeenCalledWith("stream-1", "AAA=");
	expect(await handlers["audio.finish"]({ streamId: "stream-1" }, conn)).toEqual({ text: "hello" });
	expect(finish).toHaveBeenCalledWith("stream-1");
	expect(await handlers["audio.cancel"]({ streamId: "stream-1" }, conn)).toEqual({});
	expect(cancel).toHaveBeenCalledWith("stream-1");
	conn.dispose();
	expect(dispose).toHaveBeenCalledOnce();
});

it("lists and updates standalone transcription service keys", async () => {
	const dir = mkdtempSync(join(tmpdir(), "argon-audio-rpc-"));
	try {
		const notifyProvidersChanged = vi.fn();
		const registry = {
			readSettings: () => ({ argon: { transcriptionSource: "auto" } }),
			notifyProvidersChanged,
			modelRuntime: {
				getProviderAuthStatus: () => ({ configured: false }),
				getProvider: () => undefined,
				isUsingOAuth: () => false,
			},
		} as unknown as SessionRegistry;
		const handlers = createHandlers(registry, { argonHome: dir } as never, {} as never);
		const initial = await handlers["audio.services"]({}, {} as never);
		expect(initial.services.map((s) => s.id)).toEqual(["siliconflow", "zhipu", "groq", "custom"]);

		await handlers["audio.setKey"]({ service: "siliconflow", key: "sf-secret" }, {} as never);
		expect(notifyProvidersChanged).toHaveBeenCalledOnce();

		const updated = await handlers["audio.services"]({}, {} as never);
		expect(updated.services.find((s) => s.id === "siliconflow")).toMatchObject({
			configured: true,
			keySource: "stored",
		});

		await expect(handlers["audio.setKey"]({ service: "unknown", key: "x" }, {} as never)).rejects.toMatchObject({
			code: "bad_request",
		});
		await expect(handlers["audio.setKey"]({ service: "siliconflow", key: "  " }, {} as never)).rejects.toMatchObject({
			code: "bad_request",
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
