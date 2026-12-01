/**
 * Localhost-only WebSocket bridge between the Argon Chrome Extension and `playwright-core`.
 *
 * Security:
 * - Binds strictly to 127.0.0.1.
 * - Requires a shared token (verified with timingSafeEqual) on `/extension`.
 * - Relays CDP JSON-RPC frames between `/cdp` (playwright-core) and `/extension` (chrome.debugger).
 */

import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import type { ChromeExtensionBridge } from "./provider.ts";

function tokensEqual(a: string, b: string): boolean {
	const bufA = Buffer.from(a);
	const bufB = Buffer.from(b);
	if (bufA.length !== bufB.length) return false;
	return timingSafeEqual(bufA, bufB);
}

export class ExtensionBridgeServer implements ChromeExtensionBridge {
	private readonly token: string;
	private readonly httpServer: Server;
	private readonly wss: WebSocketServer;
	private extensionSocket: WebSocket | null = null;
	private cdpSocket: WebSocket | null = null;
	private port = 0;

	constructor(token: string) {
		this.token = token;
		this.httpServer = createServer((_req, res) => {
			res.writeHead(404);
			res.end();
		});
		this.wss = new WebSocketServer({ noServer: true });
		this.httpServer.on("upgrade", (req, socket, head) => {
			this.handleUpgrade(req, socket, head);
		});
	}

	get connected(): boolean {
		return this.extensionSocket?.readyState === WebSocket.OPEN;
	}

	async start(port = 0): Promise<number> {
		if (this.port !== 0) return this.port;
		await new Promise<void>((resolve, reject) => {
			this.httpServer.once("error", reject);
			this.httpServer.listen(port, "127.0.0.1", () => {
				this.httpServer.off("error", reject);
				this.port = (this.httpServer.address() as AddressInfo).port;
				resolve();
			});
		});
		return this.port;
	}

	async getCdpWebSocketUrl(): Promise<string> {
		if (!this.port) throw new Error("ExtensionBridgeServer is not started.");
		return `ws://127.0.0.1:${this.port}/cdp`;
	}

	private handleUpgrade(req: IncomingMessage, socket: import("node:stream").Duplex, head: Buffer): void {
		const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
		if (url.pathname === "/extension") {
			const token = url.searchParams.get("token") ?? "";
			if (!tokensEqual(token, this.token)) {
				socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
				socket.destroy();
				return;
			}
			this.wss.handleUpgrade(req, socket, head, (ws) => {
				this.attachExtension(ws);
			});
			return;
		}
		if (url.pathname === "/cdp") {
			if (!this.connected) {
				socket.write("HTTP/1.1 503 Service Unavailable\r\n\r\n");
				socket.destroy();
				return;
			}
			this.wss.handleUpgrade(req, socket, head, (ws) => {
				this.attachCdpClient(ws);
			});
			return;
		}
		socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
		socket.destroy();
	}

	private attachExtension(ws: WebSocket): void {
		this.extensionSocket?.close(1000, "Replaced by new extension connection");
		this.extensionSocket = ws;
		ws.on("message", (data) => {
			if (this.cdpSocket?.readyState === WebSocket.OPEN) {
				this.cdpSocket.send(data);
			}
		});
		ws.on("close", () => {
			if (this.extensionSocket === ws) this.extensionSocket = null;
			this.cdpSocket?.close(1011, "Extension disconnected");
		});
	}

	private attachCdpClient(ws: WebSocket): void {
		this.cdpSocket?.close(1000, "Replaced by new CDP client");
		this.cdpSocket = ws;
		ws.on("message", (data) => {
			if (this.extensionSocket?.readyState === WebSocket.OPEN) {
				this.extensionSocket.send(data);
			}
		});
		ws.on("close", () => {
			if (this.cdpSocket === ws) this.cdpSocket = null;
		});
	}

	async close(): Promise<void> {
		this.extensionSocket?.close();
		this.cdpSocket?.close();
		this.wss.close();
		if (this.port !== 0) {
			await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
			this.port = 0;
		}
	}
}
