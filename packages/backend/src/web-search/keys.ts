import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { WebSearchServiceInfo } from "@argon/shared";
import { findService, services } from "./services/index.ts";

export class WebSearchKeyStore {
	private writes: Promise<void> = Promise.resolve();
	private readonly path: string;
	constructor(
		private readonly argonHome: string,
		private readonly env: NodeJS.ProcessEnv = process.env,
	) {
		this.path = join(argonHome, "web-search-keys.json");
	}
	private read(): Record<string, string> {
		try {
			const raw: unknown = JSON.parse(readFileSync(this.path, "utf8"));
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
			return Object.fromEntries(
				Object.entries(raw)
					.filter(([id, value]) => findService(id) && typeof value === "string" && value.trim())
					.map(([id, value]) => [id, (value as string).trim()]),
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				console.warn("[web-search] Unable to read web search keys, ignoring:", error);
			}
			return {};
		}
	}
	resolve(id: string): { key: string; source: "stored" | "env" } | undefined {
		const service = findService(id);
		if (!service) return undefined;
		const stored = this.read()[id];
		if (stored) return { key: stored, source: "stored" };
		const key = this.env[service.envVar]?.trim();
		return key ? { key, source: "env" } : undefined;
	}
	list(): WebSearchServiceInfo[] {
		return services.map((service) => {
			const resolved = this.resolve(service.id);
			return {
				id: service.id,
				name: service.name,
				signupUrl: service.signupUrl,
				capabilities: service.capabilities,
				configured: !!resolved,
				...(resolved ? { keySource: resolved.source } : {}),
			};
		});
	}
	set(id: string, value: string | null): Promise<void> {
		if (!findService(id)) throw new Error("Unknown web search service.");
		if (value !== null && (typeof value !== "string" || !value.trim()))
			throw new Error("Web search API key must not be empty.");
		const write = this.writes.then(async () => {
			const keys = this.read();
			if (value === null) delete keys[id];
			else keys[id] = value.trim();
			await mkdir(this.argonHome, { recursive: true, mode: 0o700 });
			const temp = `${this.path}.${randomUUID()}.tmp`;
			try {
				await writeFile(temp, `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600, flag: "wx" });
				await rename(temp, this.path);
			} finally {
				await rm(temp, { force: true });
			}
		});
		this.writes = write.catch(() => {});
		return write;
	}
}

const stores = new Map<string, WebSearchKeyStore>();
export function webSearchKeys(argonHome: string): WebSearchKeyStore {
	let store = stores.get(argonHome);
	if (!store) {
		store = new WebSearchKeyStore(argonHome);
		stores.set(argonHome, store);
	}
	return store;
}
