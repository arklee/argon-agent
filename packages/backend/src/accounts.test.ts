import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	fauxToolCall,
	normalizeContext,
	type Provider,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountRegistry, accountProvider } from "./accounts.ts";
import type { AuthFlows } from "./auth-flows.ts";
import type { MagpieHost } from "./magpie-host.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function setup() {
	const dir = mkdtempSync(join(tmpdir(), "argon-accounts-"));
	dirs.push(dir);
	const model = { id: "test", provider: "openai" } as ReturnType<Provider["getModels"]>[number];
	const base = {
		id: "openai",
		name: "OpenAI",
		auth: { apiKey: { name: "Key", login: vi.fn() } },
		getModels: () => [model],
		stream: vi.fn(createAssistantMessageEventStream),
		streamSimple: vi.fn(createAssistantMessageEventStream),
		filterModels: vi.fn((m) => m),
	} as unknown as Provider;
	const providers = new Map([[base.id, base]]);
	const runtime = {
		getProvider: (id: string) => providers.get(id),
		registerNativeProvider: (p: Provider) => providers.set(p.id, p),
		unregisterProvider: (id: string) => providers.delete(id),
		logout: vi.fn(),
		getProviderAuthStatus: vi.fn(() => ({})),
	} as unknown as ModelRuntime;
	const magpie = { isPluginProvider: () => false, accountMetadata: () => undefined } as unknown as MagpieHost;
	return { dir, base, providers, runtime, magpie, registry: () => new AccountRegistry(runtime, dir, magpie, vi.fn()) };
}
describe("account providers", () => {
	it("persists pools and defaults across account operations and validates base providers", async () => {
		const s = setup(),
			r = s.registry();
		const pool = { enabled: true, strategy: "rotate" as const, exclude: [] };
		r.setPool("openai", pool);
		r.setPoolDefault({ provider: "openai", id: "test" });
		const added = await r.add("openai", "api_key", "Work", { start: () => "flow" } as unknown as AuthFlows);
		expect(() => r.setPool(added.providerId, pool)).toThrow("base provider");
		expect(() => r.setPool("unknown", pool)).toThrow("base provider");
		expect(() => r.setPool("openai", { ...pool, strategy: "bad" } as never)).toThrow("Invalid account pool");
		await r.remove(added.providerId);
		const restored = s.registry();
		expect(restored.info("openai").pool).toEqual(pool);
		expect(restored.poolDefault).toEqual({ provider: "openai", id: "test" });
		restored.setPool("openai", null);
		restored.setPoolDefault(undefined);
		expect(s.registry().info("openai").pool).toBeUndefined();
		expect(s.registry().poolDefault).toBeUndefined();
	});
	it("maps models in both directions and follows replacement bases", () => {
		const s = setup();
		const p = accountProvider(s.runtime, "openai", "openai@abc123");
		const m = p.getModels()[0]!;
		expect(m.provider).toBe(p.id);
		p.streamSimple(m, { messages: [] } as unknown as Parameters<Provider["streamSimple"]>[1]);
		expect(s.base.streamSimple).toHaveBeenCalledWith(
			expect.objectContaining({ provider: "openai" }),
			{ messages: [] },
			undefined,
		);
		expect(p.filterModels?.([m], undefined)[0]?.provider).toBe(p.id);
		expect(s.base.filterModels).toHaveBeenCalledWith([expect.objectContaining({ provider: "openai" })], undefined);
		s.providers.set("openai", { ...s.base, name: "Replacement" });
		expect(p.name).toBe("Replacement");
		expect(p.refreshModels).toBeUndefined();
	});
	it.each(["stream", "streamSimple"] as const)("keeps account identity through %s and replay", async (method) => {
		const s = setup();
		const account = accountProvider(s.runtime, "openai", "openai@abc123");
		const source = createAssistantMessageEventStream();
		const delegate = vi.mocked(s.base[method]).mockReturnValue(source);
		const prior = {
			...fauxAssistantMessage([
				{ type: "thinking", thinking: "test", thinkingSignature: "signature" },
				fauxToolCall("read", {}, { id: "call" }),
			]),
			provider: account.id,
		};
		const other = { ...prior, provider: "openai@xyz987" };
		const context = normalizeContext({ messages: [prior, other] });
		const options = { sessionId: "session", signal: new AbortController().signal };
		const stream = account[method](account.getModels()[0]!, context, options);
		const [model, replay, passed] = delegate.mock.calls[0]!;
		expect(model.provider).toBe("openai");
		expect(passed).toBe(options);
		expect(replay.messages).toEqual([{ ...prior, provider: "openai" }, other]);
		expect(prior.provider).toBe(account.id);
		const message = { ...fauxAssistantMessage("ok", { responseId: "reply" }), provider: "openai" };
		source.push({ type: "start", partial: message });
		source.push({ type: "text_delta", partial: message, contentIndex: 0, delta: "ok" });
		source.push({ type: "done", message, reason: "stop" });
		const events = [];
		for await (const event of stream) events.push(event);
		const result = await stream.result();
		expect(result).toEqual({ ...message, provider: account.id });
		expect(message.provider).toBe("openai");
		expect(events).toMatchObject([
			{ type: "start", partial: { provider: account.id } },
			{ type: "text_delta", partial: { provider: account.id }, delta: "ok" },
			{ type: "done", message: result },
		]);
		expect(events[0]?.type === "start" && events[0].partial).toBe(
			events[1]?.type === "text_delta" && events[1].partial,
		);
	});
	it.each(["aborted", "error"] as const)("keeps the account on a first-event %s", async (reason) => {
		const s = setup();
		const account = accountProvider(s.runtime, "openai", "openai@abc123");
		const source = createAssistantMessageEventStream();
		vi.mocked(s.base.streamSimple).mockReturnValue(source);
		const stream = account.streamSimple(account.getModels()[0]!, normalizeContext({ messages: [] }));
		const error = { ...fauxAssistantMessage([], { stopReason: reason, errorMessage: "failed" }), provider: "openai" };
		source.push({ type: "error", error, reason });
		const result = await stream.result();
		expect(result).toEqual({ ...error, provider: account.id });
		const events = [];
		for await (const event of stream) events.push(event);
		expect(events).toEqual([{ type: "error", reason, error: result }]);
	});
	it("preserves synchronous errors from streamSimple", () => {
		const s = setup();
		const account = accountProvider(s.runtime, "openai", "openai@abc123");
		vi.mocked(s.base.streamSimple).mockImplementation(() => {
			throw new Error("Missing auth");
		});
		expect(() => account.streamSimple(account.getModels()[0]!, normalizeContext({ messages: [] }))).toThrow(
			"Missing auth",
		);
	});
	it("round-trips deferred handles and result-only streams without mutating the source", async () => {
		const s = setup();
		const account = accountProvider(s.runtime, "openai", "openai@abc123");
		const model = account.getModels()[0]!;
		const handle = { provider: "openai", api: "test", modelId: model.id, id: "response" };
		const pending = { ...fauxAssistantMessage([], { stopReason: "deferred", deferred: handle }), provider: "openai" };
		const source = createAssistantMessageEventStream();
		vi.mocked(s.base.streamSimple).mockReturnValue(source);
		source.end(pending);
		const result = await account.streamSimple(model, normalizeContext({ messages: [] })).result();
		expect(result.deferred).toEqual({ ...handle, provider: account.id });
		expect(handle.provider).toBe("openai");
		expect(account.fetchDeferred).toBeUndefined();
		const fetched = createAssistantMessageEventStream();
		fetched.end({ ...fauxAssistantMessage("ok"), provider: "openai" });
		s.base.fetchDeferred = vi.fn(() => fetched);
		s.base.cancelDeferred = vi.fn(async () => {});
		expect((await account.fetchDeferred!(model, result.deferred!).result()).provider).toBe(account.id);
		await account.cancelDeferred!(model, result.deferred!);
		for (const call of [s.base.fetchDeferred, s.base.cancelDeferred]) {
			expect(call).toHaveBeenCalledWith({ ...model, provider: "openai" }, handle);
			expect(vi.mocked(call).mock.contexts[0]).toBe(s.base);
		}
	});
	it("persists accounts and labels privately, removes extras and refuses base removal", async () => {
		const s = setup();
		const r = s.registry();
		const added = await r.add("openai", "api_key", "Work", { start: () => "flow" } as unknown as AuthFlows);
		expect(added.flowId).toBe("flow");
		expect(statSync(join(s.dir, "accounts.json")).mode & 0o777).toBe(0o600);
		const restored = s.registry();
		expect(restored.info(added.providerId)).toMatchObject({ baseProvider: "openai", accountLabel: "Work" });
		restored.rename(added.providerId, "");
		expect(restored.info(added.providerId).accountLabel).toBeUndefined();
		await expect(restored.remove("openai")).rejects.toMatchObject({ code: "bad_request" });
		await restored.remove(added.providerId);
		expect(s.runtime.getProvider(added.providerId)).toBeUndefined();
		expect(JSON.parse(readFileSync(join(s.dir, "accounts.json"), "utf8")).accounts).toEqual([]);
	});
	it("discards an added account whose sign-in did not store a credential", async () => {
		const s = setup();
		const r = s.registry();
		const added = await r.add("openai", "api_key", "Work", { start: () => "flow" } as unknown as AuthFlows);
		r.discardUnsignedAlias(added.providerId);
		expect(s.runtime.getProvider(added.providerId)).toBeUndefined();
		expect(JSON.parse(readFileSync(join(s.dir, "accounts.json"), "utf8"))).toEqual({ accounts: [], labels: {} });
		r.discardUnsignedAlias("openai");
		expect(s.runtime.getProvider("openai")).toBeDefined();
	});
	it("keeps an added account whose credential is stored", async () => {
		const s = setup();
		const r = s.registry();
		const added = await r.add("openai", "api_key", undefined, { start: () => "flow" } as unknown as AuthFlows);
		vi.mocked(s.runtime.getProviderAuthStatus).mockReturnValue({ configured: true, source: "stored" });
		r.discardUnsignedAlias(added.providerId);
		expect(s.runtime.getProvider(added.providerId)).toBeDefined();
	});
	it("preserves malformed files and refuses writes", () => {
		const s = setup();
		const file = join(s.dir, "accounts.json");
		writeFileSync(file, "broken");
		const r = s.registry();
		expect(() => r.rename("openai", "x")).toThrow("refusing to overwrite");
		expect(readFileSync(file, "utf8")).toBe("broken");
	});
	it("re-registers retained aliases when their base appears and disappears", () => {
		const s = setup();
		writeFileSync(
			join(s.dir, "accounts.json"),
			JSON.stringify({ accounts: [{ id: "openai@abc123", base: "openai" }], labels: {} }),
		);
		s.providers.delete("openai");
		const r = s.registry();
		expect(s.providers.has("openai@abc123")).toBe(false);
		s.providers.set("openai", s.base);
		r.sync();
		expect(s.providers.has("openai@abc123")).toBe(true);
		s.providers.delete("openai");
		r.sync();
		expect(s.providers.has("openai@abc123")).toBe(false);
	});
});

it("survives a real runtime refresh when a custom base disappears and reappears", async () => {
	const s = setup();
	const modelsPath = join(s.dir, "models.json");
	const config = JSON.stringify({
		providers: {
			fixture: {
				baseUrl: "https://example.invalid/v1",
				api: "openai-completions",
				apiKey: "test",
				models: [{ id: "test" }],
			},
		},
	});
	writeFileSync(modelsPath, config);
	const runtime = await ModelRuntime.create({
		modelsPath,
		authPath: join(s.dir, "auth.json"),
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const registry = new AccountRegistry(runtime, s.dir, s.magpie, vi.fn());
	const added = await registry.add("fixture", "api_key", undefined, { start: () => "flow" } as unknown as AuthFlows);
	expect(runtime.getProvider(added.providerId)?.getModels()[0]?.provider).toBe(added.providerId);
	writeFileSync(modelsPath, '{"providers":{}}');
	await runtime.refresh({ allowNetwork: false });
	registry.sync();
	expect(runtime.getProvider(added.providerId)).toBeUndefined();
	writeFileSync(modelsPath, config);
	await runtime.refresh({ allowNetwork: false });
	registry.sync();
	expect(runtime.getProvider(added.providerId)?.getModels()[0]?.provider).toBe(added.providerId);
	await runtime.settleCredentialWrites();
});

it.each(["generateImages", "classify"] as const)("maps %s models back to the base", (operation) => {
	const s = setup();
	const delegate = vi.fn();
	s.providers.set("openai", { ...s.base, [operation]: delegate });
	const provider = accountProvider(s.runtime, "openai", "openai@abc123");
	const invoke = provider[operation] as (...args: unknown[]) => unknown;
	const context = { fixture: true };
	invoke({ provider: provider.id, id: "test" }, context);
	expect(delegate).toHaveBeenCalledWith({ provider: "openai", id: "test" }, context);
	expect(delegate.mock.contexts[0]).toBe(s.providers.get("openai"));
});

it("maps all model types and availability filters to the account", () => {
	const s = setup();
	const models = [
		{ provider: "openai", id: "chat" },
		{ provider: "openai", id: "image", type: "image" },
	];
	const filter = vi.fn((m) => m);
	s.providers.set("openai", { ...s.base, getAllModels: () => models, filterAllModels: filter } as unknown as Provider);
	const provider = accountProvider(s.runtime, "openai", "openai@abc123");
	const aliased = provider.getAllModels!();
	expect(aliased.every((m) => m.provider === provider.id)).toBe(true);
	expect(provider.filterAllModels!(aliased, undefined).every((m) => m.provider === provider.id)).toBe(true);
	expect(filter).toHaveBeenCalledWith(models, undefined);
});
