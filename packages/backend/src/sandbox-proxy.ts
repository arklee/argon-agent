import { lookup } from "node:dns/promises";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { log } from "./log.ts";
import { isPrivateOrLoopbackIp } from "./sandbox-domain.ts";

export interface ProxyDecisionRequest {
	host: string;
	port: number;
	token?: string;
}

export type ProxyDecider = (request: ProxyDecisionRequest) => Promise<boolean>;

function parseProxyToken(header: string | string[] | undefined): string | undefined {
	const raw = Array.isArray(header) ? header[0] : header;
	if (!raw) return undefined;
	const match = /^Basic\s+(.+)$/i.exec(raw.trim());
	if (!match?.[1]) return undefined;
	try {
		const decoded = Buffer.from(match[1], "base64").toString("utf8");
		const sep = decoded.indexOf(":");
		if (sep < 0) return undefined;
		const user = decoded.slice(0, sep);
		const pass = decoded.slice(sep + 1);
		return user === "argon" && pass ? pass : undefined;
	} catch {
		return undefined;
	}
}

function parseConnectTarget(authority: string): { host: string; port: number } | undefined {
	if (!authority) return undefined;
	if (authority.startsWith("[")) {
		const close = authority.indexOf("]");
		if (close <= 1) return undefined;
		const host = authority.slice(1, close);
		const rest = authority.slice(close + 1);
		if (!rest.startsWith(":")) return undefined;
		const port = Number(rest.slice(1));
		if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
		return { host, port };
	}
	const colon = authority.lastIndexOf(":");
	if (colon <= 0) return undefined;
	const host = authority.slice(0, colon);
	const port = Number(authority.slice(colon + 1));
	if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
	return { host, port };
}

async function resolvePublicDestination(host: string): Promise<string | undefined> {
	const clean = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
	if (net.isIP(clean) !== 0) {
		return isPrivateOrLoopbackIp(clean) ? undefined : clean;
	}
	try {
		const resolved = await lookup(clean, { all: true });
		if (resolved.length === 0) return undefined;
		if (resolved.some((entry) => isPrivateOrLoopbackIp(entry.address))) return undefined;
		return resolved[0]?.address;
	} catch {
		return undefined;
	}
}

function rejectHttpResponse(res: http.ServerResponse, status = 403, message = "Blocked by Argon sandbox proxy"): void {
	if (res.headersSent) {
		res.destroy();
		return;
	}
	res.writeHead(status, {
		"Content-Type": "text/plain",
		"X-Argon-Sandbox-Blocked": "1",
		Connection: "close",
	});
	res.end(message);
}

function rejectConnectSocket(socket: net.Socket, status = "403 Forbidden"): void {
	if (socket.destroyed) return;
	socket.end(`HTTP/1.1 ${status}\r\nX-Argon-Sandbox-Blocked: 1\r\nConnection: close\r\n\r\n`);
}

export class SandboxProxy {
	private server: http.Server | undefined;
	private unixServer?: http.Server;
	// HTTP closeAllConnections does not close upgraded CONNECT tunnels.
	private readonly tunnels = new Set<net.Socket>();
	private dir?: string;
	private _port = 0;

	get socketDir() {
		return this.dir;
	}

	constructor(private readonly decide: ProxyDecider) {}

	get port(): number {
		return this._port;
	}

	private createServer() {
		const server = http.createServer((req, res) => {
			void this.handleHttpRequest(req, res).catch((error) => {
				log.debug(`SandboxProxy HTTP error: ${error instanceof Error ? error.message : error}`);
				rejectHttpResponse(res, 502, "Bad Gateway");
			});
		});
		server.on("connect", (req, clientSocket, head) => {
			const socket = clientSocket as net.Socket;
			this.tunnels.add(socket);
			socket.once("close", () => this.tunnels.delete(socket));
			clientSocket.on("error", () => {});
			void this.handleConnect(req, clientSocket as net.Socket, head).catch((error) => {
				log.debug(`SandboxProxy CONNECT error: ${error instanceof Error ? error.message : error}`);
				rejectConnectSocket(clientSocket as net.Socket, "502 Bad Gateway");
			});
		});
		server.on("clientError", (_err, socket) => {
			if (!socket.destroyed) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
		});
		return server;
	}

	async start(withUnixSocket = false): Promise<number> {
		if (this.server) return this._port;
		const server = this.createServer();
		await new Promise<void>((resolve, reject) => {
			const onError = (err: Error) => reject(err);
			server.once("error", onError);
			server.listen(0, "127.0.0.1", () => {
				server.off("error", onError);
				const addr = server.address();
				if (!addr || typeof addr === "string") {
					reject(new Error("SandboxProxy failed to bind TCP port"));
					return;
				}
				this._port = addr.port;
				this.server = server;
				resolve();
			});
		});
		if (withUnixSocket) {
			try {
				this.dir = await mkdtemp(join(tmpdir(), "argon-proxy-"));
				const path = join(this.dir, "proxy.sock");
				const unix = this.createServer();
				this.unixServer = unix;
				await new Promise<void>((resolve, reject) => {
					unix.once("error", reject);
					unix.listen(path, () => {
						unix.off("error", reject);
						resolve();
					});
				});
			} catch (error) {
				await this.close();
				throw error;
			}
		}
		return this._port;
	}

	private async handleConnect(req: http.IncomingMessage, clientSocket: net.Socket, head: Buffer): Promise<void> {
		const target = parseConnectTarget(req.url ?? "");
		if (!target) {
			rejectConnectSocket(clientSocket, "400 Bad Request");
			return;
		}
		const token = parseProxyToken(req.headers["proxy-authorization"]);
		const allowed = await this.decide({ host: target.host, port: target.port, token });
		if (!allowed || clientSocket.destroyed) {
			rejectConnectSocket(clientSocket);
			return;
		}

		const destinationIp = await resolvePublicDestination(target.host);
		if (!destinationIp || clientSocket.destroyed) {
			rejectConnectSocket(clientSocket);
			return;
		}

		const upstream = net.connect({ host: destinationIp, port: target.port });
		upstream.on("error", () => {
			if (!clientSocket.destroyed) rejectConnectSocket(clientSocket, "502 Bad Gateway");
			upstream.destroy();
		});
		clientSocket.on("error", () => {
			upstream.destroy();
		});
		clientSocket.on("close", () => {
			upstream.destroy();
		});
		upstream.on("close", () => {
			clientSocket.destroy();
		});

		upstream.once("connect", () => {
			if (clientSocket.destroyed) {
				upstream.destroy();
				return;
			}
			clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			if (head.length > 0) upstream.write(head);
			upstream.pipe(clientSocket);
			clientSocket.pipe(upstream);
		});
	}

	private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		if (!req.url) {
			rejectHttpResponse(res, 400, "Missing URL");
			return;
		}
		let parsed: URL;
		try {
			parsed = new URL(req.url);
		} catch {
			rejectHttpResponse(res, 400, "Invalid proxy URL");
			return;
		}
		if (parsed.protocol !== "http:") {
			rejectHttpResponse(res, 400, "Unsupported protocol");
			return;
		}
		const port = parsed.port ? Number(parsed.port) : 80;
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			rejectHttpResponse(res, 400, "Invalid port");
			return;
		}
		const host = parsed.hostname;
		const token = parseProxyToken(req.headers["proxy-authorization"]);
		const allowed = await this.decide({ host, port, token });
		if (!allowed || res.destroyed) {
			rejectHttpResponse(res);
			return;
		}

		const destinationIp = await resolvePublicDestination(host);
		if (!destinationIp || res.destroyed) {
			rejectHttpResponse(res);
			return;
		}

		const headers = { ...req.headers };
		delete headers["proxy-authorization"];
		delete headers["proxy-connection"];
		headers.host = parsed.host;

		const upstreamReq = http.request(
			{
				host: destinationIp,
				port,
				method: req.method,
				path: `${parsed.pathname}${parsed.search}`,
				headers,
			},
			(upstreamRes) => {
				res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
				upstreamRes.pipe(res);
			},
		);
		upstreamReq.on("error", () => {
			rejectHttpResponse(res, 502, "Upstream request failed");
		});
		req.on("error", () => {
			upstreamReq.destroy();
		});
		res.on("close", () => {
			upstreamReq.destroy();
		});
		req.pipe(upstreamReq);
	}

	async close(): Promise<void> {
		const servers = [this.server, this.unixServer];
		const dir = this.dir;
		this.server = this.unixServer = this.dir = undefined;
		this._port = 0;
		for (const socket of this.tunnels) socket.destroy();
		await Promise.all(
			servers.map(async (server) => {
				if (!server?.listening) return;
				await new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections();
				});
			}),
		);
		if (dir) await rm(dir, { recursive: true, force: true });
	}
}
