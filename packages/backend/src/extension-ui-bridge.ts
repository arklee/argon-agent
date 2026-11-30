import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { ExtensionClientContribution, Methods, SessionEvent } from "@argon/shared";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { log } from "./log.ts";

type UiEvent = Extract<
	SessionEvent,
	{ type: "extension_state_changed" | "extension_event" | "extension_client_changed" }
>;
type Handler = (method: string, params: unknown) => unknown | Promise<unknown>;
type ClientModule = Methods["extensions.clientModule"]["result"];
const MAX_CLIENT_BYTES = 2 * 1024 * 1024;
const MAX_CONTRIBUTIONS = 16;

function readClientCode(path: string): string {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > MAX_CLIENT_BYTES) throw new Error("Expected a regular file up to 2 MiB");
		const buffer = Buffer.alloc(stat.size + 1);
		let bytes = 0;
		while (bytes < buffer.length) {
			const read = readSync(fd, buffer, bytes, buffer.length - bytes, null);
			if (read === 0) return buffer.toString("utf8", 0, bytes);
			bytes += read;
		}
		throw new Error("Client script grew while reading");
	} finally {
		closeSync(fd);
	}
}

function parseContribution(raw: unknown): ExtensionClientContribution | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const { slot, id, title, description } = raw as Record<string, unknown>;
	if (typeof id !== "string" || id.length > 64 || !/^[a-z0-9][a-z0-9._-]*$/i.test(id)) return undefined;
	if (typeof title !== "string" || title.length > 80) return undefined;
	if (slot === "sidePanel.tab") return { slot, id, title };
	if (slot !== "settings.section") return undefined;
	if (description === undefined) return { slot, id, title };
	if (typeof description === "string" && description.length <= 200) return { slot, id, title, description };
}

function normalize(value: unknown): unknown {
	const json = JSON.stringify(value);
	if (json === undefined) throw new Error("Value is not JSON serializable");
	return JSON.parse(json);
}

function payload(raw: unknown): Record<string, unknown> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const data = raw as Record<string, unknown>;
	if (typeof data.namespace !== "string" || data.namespace.length === 0 || data.namespace.length > 128)
		return undefined;
	return data;
}

export interface ExtensionUiBridge {
	extension: InlineExtension;
	onEvent(listener: (event: UiEvent) => void): void;
	clear(): void;
	clientModule(namespace: string): ClientModule;
	call(namespace: string, method: string, params: unknown): Promise<unknown>;
}

export function createExtensionUiBridge(): ExtensionUiBridge {
	const handlers = new Map<string, Handler>();
	const clients = new Map<string, ClientModule>();
	let listener: ((event: UiEvent) => void) | undefined;
	const pending: UiEvent[] = [];
	const emit = (event: UiEvent) => {
		if (listener) listener(event);
		else pending.push(event);
	};
	const extension: InlineExtension = {
		name: "argon-ui-bridge",
		hidden: true,
		factory: (pi) => {
			pi.events.on("argon:ui:client", (raw) => {
				const data = payload(raw);
				if (!data || typeof data.path !== "string" || !isAbsolute(data.path) || !Array.isArray(data.contributes))
					return log.warn("Invalid argon:ui:client payload");
				const namespace = data.namespace as string;
				let code: string;
				try {
					code = readClientCode(data.path);
				} catch (error) {
					return log.warn(`Could not read argon:ui:client script for ${namespace}`, error);
				}
				const contributes: ExtensionClientContribution[] = [];
				if (data.contributes.length > MAX_CONTRIBUTIONS)
					log.warn(`Dropping excess argon:ui:client contributions for ${namespace}`);
				for (const item of data.contributes.slice(0, MAX_CONTRIBUTIONS)) {
					const contribution = parseContribution(item);
					if (contribution) contributes.push(contribution);
					else log.warn(`Dropping invalid argon:ui:client contribution for ${namespace}`);
				}
				const hash = createHash("sha256").update(code).digest("hex");
				clients.set(namespace, { hash, code });
				emit({ type: "extension_client_changed", namespace, client: { hash, contributes } });
			});
			pi.events.on("argon:ui:serve", (raw) => {
				const data = payload(raw);
				if (!data || typeof data.handle !== "function") return log.debug("Invalid argon:ui:serve payload");
				handlers.set(data.namespace as string, data.handle as Handler);
			});
			pi.events.on("argon:ui:state", (raw) => {
				const data = payload(raw);
				if (!data) return log.debug("Invalid argon:ui:state payload");
				try {
					const state = data.state === undefined ? undefined : normalize(data.state);
					emit({ type: "extension_state_changed", namespace: data.namespace as string, state });
				} catch {
					log.warn("Dropping non-JSON argon:ui:state payload");
				}
			});
			pi.events.on("argon:ui:event", (raw) => {
				const data = payload(raw);
				if (!data || typeof data.name !== "string") return log.debug("Invalid argon:ui:event payload");
				try {
					const value = data.data === undefined ? undefined : normalize(data.data);
					emit({ type: "extension_event", namespace: data.namespace as string, name: data.name, data: value });
				} catch {
					log.warn("Dropping non-JSON argon:ui:event payload");
				}
			});
			pi.on("session_start", () => pi.events.emit("argon:ui:hello", { version: 1 }));
		},
	};
	return {
		extension,
		onEvent(next) {
			listener = next;
			for (const event of pending.splice(0)) next(event);
		},
		clear() {
			handlers.clear();
			const namespaces = [...clients.keys()];
			clients.clear();
			for (const namespace of namespaces) emit({ type: "extension_client_changed", namespace });
		},
		clientModule(namespace) {
			const client = clients.get(namespace);
			if (!client) throw new Error(`No extension UI client for namespace: ${namespace}`);
			return client;
		},
		async call(namespace, method, params) {
			const handle = handlers.get(namespace);
			if (!handle) throw new Error(`No extension UI handler for namespace: ${namespace}`);
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const result = await Promise.race([
					Promise.resolve().then(() => handle(method, params)),
					new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(new Error("Extension UI call timed out")), 60_000);
					}),
				]);
				try {
					return normalize(result);
				} catch {
					throw new Error("Extension UI call result is not JSON serializable");
				}
			} finally {
				if (timer) clearTimeout(timer);
			}
		},
	};
}
