import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ThinkingLevel } from "@argon/shared";
import { baseProviderOf } from "./accounts.ts";
import { log } from "./log.ts";

const VALID_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh"]);
type Model = { provider: string; id: string };

export class ModelPrefs {
	private readonly path: string;
	private readonly thinking = new Map<string, ThinkingLevel>();
	private writing = Promise.resolve();

	constructor(argonHome: string) {
		this.path = join(argonHome, "model-prefs.json");
		try {
			const data: unknown = JSON.parse(readFileSync(this.path, "utf8"));
			if (!data || typeof data !== "object" || !("thinking" in data)) return;
			const entries = data.thinking;
			if (!entries || typeof entries !== "object" || Array.isArray(entries)) return;
			for (const [key, level] of Object.entries(entries)) {
				if (typeof level === "string" && VALID_LEVELS.has(level)) this.thinking.set(key, level);
			}
		} catch {
			// Missing or malformed preferences are treated as empty.
		}
	}

	thinkingLevel(model: Model): ThinkingLevel | undefined {
		return this.thinking.get(`${baseProviderOf(model.provider)}/${model.id}`);
	}

	setThinkingLevel(model: Model, level: ThinkingLevel): Promise<void> {
		if (!VALID_LEVELS.has(level)) return Promise.resolve();
		this.thinking.set(`${baseProviderOf(model.provider)}/${model.id}`, level);
		const data = { thinking: Object.fromEntries(this.thinking) };
		this.writing = this.writing.then(async () => {
			const tmp = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
			try {
				await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
				await rename(tmp, this.path);
			} catch (error) {
				await unlink(tmp).catch(() => undefined);
				log.error("could not save model preferences", error);
			}
		});
		return this.writing;
	}

	async flush(): Promise<void> {
		await this.writing;
	}
}
