import { randomInt, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AccountPool, AuthType, ProviderInfo } from "@argon/shared";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type DeferredHandle,
	lazyStream,
	type Model,
	type Provider,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AuthFlows } from "./auth-flows.ts";
import { log } from "./log.ts";
import type { MagpieHost } from "./magpie-host.ts";
import { RequestError } from "./request-error.ts";

export function baseProviderOf(id: string): string {
	const at = id.lastIndexOf("@");
	return at > 0 ? id.slice(0, at) : id;
}

function remapHandle(handle: DeferredHandle, from: string, to: string): DeferredHandle {
	return handle.provider === from ? { ...handle, provider: to } : handle;
}

function remapReply(message: AssistantMessage, from: string, to: string): AssistantMessage {
	if (message.provider !== from) return message;
	const reply = { ...message, provider: to };
	if (message.deferred) reply.deferred = remapHandle(message.deferred, from, to);
	return reply;
}

/** pi persists the response provider and uses it to pick the account on resume. */
function accountStream(model: Model<Api>, base: string, source: AssistantMessageEventStream, signal?: AbortSignal) {
	// A partial is a live object shared by all its updates, not a snapshot per token.
	const replies = new WeakMap<AssistantMessage, AssistantMessage>();
	const reply = (message: AssistantMessage) => {
		if (message.provider !== base) return message;
		const mapped = remapReply(message, base, model.provider);
		const existing = replies.get(message);
		if (existing) return Object.assign(existing, mapped);
		replies.set(message, mapped);
		return mapped;
	};
	return lazyStream(
		model,
		async () => ({
			async *[Symbol.asyncIterator]() {
				for await (const event of source) {
					if (event.type === "done") yield { ...event, message: reply(event.message) };
					else if (event.type === "error") yield { ...event, error: reply(event.error) };
					else yield { ...event, partial: reply(event.partial) };
				}
			},
			// A deferred response may finish via end(result) without a terminal event.
			result: async () => reply(await source.result()),
		}),
		undefined,
		signal,
	);
}

export function accountProvider(runtime: Pick<ModelRuntime, "getProvider">, base: string, id: string): Provider {
	// A runtime refresh recomposes aliases before the registry can remove missing bases.
	let last = runtime.getProvider(base);
	const current = () => {
		const provider = runtime.getProvider(base);
		if (provider) last = provider;
		if (!last) throw new Error(`Missing base provider: ${base}`);
		return last;
	};
	const map = <T extends { provider: string }>(model: T, provider: string): T => ({ ...model, provider });
	// The underlying API matches previous replies by provider to replay signatures and tool calls.
	const replay = (context: TranscriptContext): TranscriptContext => ({
		...context,
		messages: context.messages.map((m) => (m.role === "assistant" ? remapReply(m, id, base) : m)),
	});
	const wrapper: Provider = {
		id,
		get name() {
			return current().name;
		},
		get baseUrl() {
			return current().baseUrl;
		},
		get headers() {
			return current().headers;
		},
		get auth() {
			return current().auth;
		},
		getModels: () => (runtime.getProvider(base) ? current().getModels() : []).map((m) => map(m, id)),
		getAllModels: () =>
			(runtime.getProvider(base) ? (current().getAllModels?.() ?? current().getModels()) : []).map((m) => map(m, id)),

		stream: (model, context, options) =>
			accountStream(model, base, current().stream(map(model, base), replay(context), options), options?.signal),
		streamSimple: (model, context, options) =>
			accountStream(model, base, current().streamSimple(map(model, base), replay(context), options), options?.signal),
		get fetchDeferred(): Provider["fetchDeferred"] {
			if (!current().fetchDeferred) return undefined;
			return (model, handle, ...options) => {
				const source = current().fetchDeferred!(map(model, base), remapHandle(handle, id, base), ...options);
				return accountStream(model, base, source, options[0]?.signal);
			};
		},
		get cancelDeferred(): Provider["cancelDeferred"] {
			if (!current().cancelDeferred) return undefined;
			return (model, handle, ...options) =>
				current().cancelDeferred!(map(model, base), remapHandle(handle, id, base), ...options);
		},
		filterModels: (models, credential) => {
			const p = current();
			const mapped = models.map((m) => map(m, base));
			return (p.filterModels?.(mapped, credential) ?? mapped).map((m) => map(m, id));
		},
		filterAllModels: (models, credential) => {
			const p = current();
			const mapped = models.map((m) => map(m, base));
			if (p.filterAllModels) return p.filterAllModels(mapped, credential).map((m) => map(m, id));
			const chats = mapped.filter((m) => !m.type || m.type === "chat");
			const filtered = p.filterModels?.(chats as ReturnType<Provider["getModels"]>, credential) ?? chats;
			return [...filtered, ...mapped.filter((m) => m.type && m.type !== "chat")].map((m) => map(m, id));
		},
	};
	// Optional operations remain lazy as a models.json replacement can change capabilities.
	for (const key of ["generateImages", "classify"] as const) {
		Object.defineProperty(wrapper, key, {
			get: () => {
				if (!current()[key]) return undefined;
				return (model: { provider: string }, ...args: unknown[]) => {
					const p = current();
					const fn = p[key] as (...args: unknown[]) => unknown;
					return fn.call(p, map(model, base), ...args);
				};
			},
		});
	}
	return wrapper;
}

type Data = {
	accounts: { id: string; base: string }[];
	labels: Record<string, string>;
	pools?: Record<string, AccountPool>;
	poolDefault?: { provider: string; id: string };
};
function validPool(value: AccountPool): boolean {
	return (
		!!value &&
		typeof value.enabled === "boolean" &&
		["quota", "rotate"].includes(value.strategy) &&
		Array.isArray(value.exclude) &&
		value.exclude.every((id) => typeof id === "string")
	);
}
export class AccountRegistry {
	private data: Data = { accounts: [], labels: {} };
	private readonly file: string;
	private writable = true;
	private registered = new Set<string>();
	constructor(
		private readonly runtime: ModelRuntime,
		agentDir: string,
		private readonly magpie: MagpieHost,
		private readonly changed: () => void,
	) {
		this.file = join(agentDir, "accounts.json");
		try {
			const value = JSON.parse(readFileSync(this.file, "utf8"));
			if (
				!value ||
				!Array.isArray(value.accounts) ||
				!value.labels ||
				typeof value.labels !== "object" ||
				Array.isArray(value.labels) ||
				!value.accounts.every(
					(a: { id: string; base: string }) =>
						a &&
						typeof a.base === "string" &&
						a.base.length > 0 &&
						typeof a.id === "string" &&
						a.id.startsWith(`${a.base}@`) &&
						/^[a-z0-9]{6}$/.test(a.id.slice(a.base.length + 1)),
				) ||
				!Object.values(value.labels).every((v) => typeof v === "string") ||
				new Set(value.accounts.map((a: { id: string }) => a.id)).size !== value.accounts.length
			)
				throw Error("Invalid accounts file");
			if (
				value.pools !== undefined &&
				(!value.pools ||
					typeof value.pools !== "object" ||
					Array.isArray(value.pools) ||
					!Object.values(value.pools).every((p) => validPool(p as AccountPool)))
			)
				throw Error("Invalid pools");
			if (
				value.poolDefault !== undefined &&
				(!value.poolDefault ||
					typeof value.poolDefault.provider !== "string" ||
					typeof value.poolDefault.id !== "string")
			)
				throw Error("Invalid pool default");
			this.data = value;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				this.writable = false;
				log.warn(`Reading accounts: ${error}`);
			}
		}
		this.sync();
	}
	private save(data: Data) {
		if (!this.writable) throw new Error("Accounts file could not be read; refusing to overwrite it");
		mkdirSync(dirname(this.file), { recursive: true });
		const tmp = `${this.file}.${randomUUID()}`;
		try {
			writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
			renameSync(tmp, this.file);
		} finally {
			rmSync(tmp, { force: true });
		}
		this.data = data;
	}
	sync() {
		for (const { id, base } of this.data.accounts) {
			if (this.runtime.getProvider(base) && !this.magpie.isPluginProvider(base)) {
				if (!this.registered.has(id) || !this.runtime.getProvider(id)) {
					this.runtime.registerNativeProvider(accountProvider(this.runtime, base, id));
					this.registered.add(id);
				}
			} else if (this.registered.delete(id)) this.runtime.unregisterProvider(id);
		}
	}
	/** Only aliases backed by accountProvider, not plugin accounts or arbitrary ids containing @. */
	nativeAccountBase(id: string): string | undefined {
		return this.registered.has(id) ? this.data.accounts.find((a) => a.id === id)?.base : undefined;
	}
	info(id: string): Pick<ProviderInfo, "baseProvider" | "accountLabel" | "multiAccount" | "pool"> {
		const p = this.runtime.getProvider(id);
		const metadata = this.magpie.accountMetadata(id);
		const base = this.data.accounts.find((a) => a.id === id)?.base ?? metadata?.base;
		return {
			baseProvider: base && base !== id ? base : undefined,
			pool: !base || base === id ? this.pool(id) : undefined,
			// Not getProviderAuthStatus().label: that names where a key comes from (an env var), not an account.
			accountLabel: this.data.labels[id] ?? metadata?.label,
			multiAccount:
				base && base !== id
					? undefined
					: this.magpie.isPluginProvider(id)
						? this.magpie.supportsMultiAccount(id)
						: !!(p?.auth.oauth?.login || p?.auth.apiKey?.login),
		};
	}
	pool(base: string): AccountPool | undefined {
		const pools = this.data.pools;
		const pool = pools && Object.hasOwn(pools, base) ? pools[base] : undefined;
		return pool ? { ...pool, exclude: [...pool.exclude] } : undefined;
	}
	get poolDefault() {
		return this.data.poolDefault && { ...this.data.poolDefault };
	}
	setPoolDefault(value: Data["poolDefault"]) {
		this.save({ ...this.data, poolDefault: value });
	}
	setPool(base: string, pool: AccountPool | null) {
		if (!this.runtime.getProvider(base) || baseProviderOf(base) !== base || this.info(base).baseProvider)
			throw new RequestError("bad_request", "Expected an existing base provider");
		if (pool !== null && !validPool(pool)) throw new RequestError("bad_request", "Invalid account pool");
		const pools = { ...this.data.pools };
		if (pool === null) delete pools[base];
		else
			Object.defineProperty(pools, base, {
				value: { ...pool, exclude: [...pool.exclude] },
				enumerable: true,
				configurable: true,
				writable: true,
			});
		this.save({ ...this.data, pools });
		this.changed();
	}
	rename(id: string, label: string) {
		if (!this.runtime.getProvider(id) && !this.data.accounts.some((a) => a.id === id))
			throw new RequestError("bad_request", "Unknown provider");
		const labels = { ...this.data.labels };
		if (label) labels[id] = label;
		else delete labels[id];
		this.save({ ...this.data, labels });
		this.changed();
	}
	async add(base: string, type: AuthType, label: string | undefined, auth: AuthFlows) {
		if (!this.writable) throw new Error("Accounts file could not be read; refusing to overwrite it");
		if (!this.info(base).multiAccount || baseProviderOf(base) !== base)
			throw new RequestError("bad_request", "Provider does not support additional accounts");
		const p = this.runtime.getProvider(base);
		if (!(type === "oauth" ? p?.auth.oauth?.login : p?.auth.apiKey?.login))
			throw new RequestError("bad_request", "Unsupported login method");
		let id: string;
		do {
			id = `${base}@${Array.from({ length: 6 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[randomInt(36)]).join("")}`;
		} while (this.runtime.getProvider(id) || this.data.accounts.some((a) => a.id === id));
		if (this.magpie.isPluginProvider(base)) {
			if (label !== undefined) this.save({ ...this.data, labels: { ...this.data.labels, [id]: label } });
			await this.magpie.addAccount(id);
		} else {
			this.save({
				...this.data,
				accounts: [...this.data.accounts, { id, base }],
				labels: label ? { ...this.data.labels, [id]: label } : this.data.labels,
			});
			this.sync();
		}
		const flowId = auth.start(id, type);
		this.changed();
		return { providerId: id, flowId };
	}
	/** An added account whose sign-in did not succeed is not kept (`accounts.add`). */
	discardUnsignedAlias(id: string) {
		const alias = this.data.accounts.find((a) => a.id === id);
		if (!alias || this.runtime.getProviderAuthStatus(id).source === "stored") return;
		this.runtime.unregisterProvider(id);
		this.registered.delete(id);
		const labels = { ...this.data.labels };
		delete labels[id];
		this.save({ ...this.data, accounts: this.data.accounts.filter((a) => a.id !== id), labels });
		this.changed();
	}
	async remove(id: string) {
		const alias = this.data.accounts.find((a) => a.id === id);
		if (!alias && !this.magpie.accountMetadata(id)?.base)
			throw new RequestError("bad_request", "Cannot remove a base provider");
		if (!this.writable) throw new Error("Accounts file could not be read; refusing to overwrite it");
		if (!alias) await this.magpie.removeAccount(id);
		await this.runtime.logout(id);
		if (!alias) await this.magpie.syncAccounts();
		if (alias) {
			this.runtime.unregisterProvider(id);
			this.registered.delete(id);
		}
		const labels = { ...this.data.labels };
		delete labels[id];
		this.save({ ...this.data, accounts: this.data.accounts.filter((a) => a.id !== id), labels });
		this.changed();
	}
}
