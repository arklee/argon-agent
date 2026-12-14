import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	AutoTitleController,
	lowestReasoningLevel,
	parseTitleOutput,
	resolveTitleModel,
	type TitleModel,
} from "./auto-title.ts";

function makeModel(overrides: Partial<TitleModel> = {}): TitleModel {
	return {
		id: "gpt-4o",
		name: "GPT-4o",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		reasoning: false,
		contextWindow: 128_000,
		maxTokens: 4096,
		...overrides,
	};
}

function makeFakeRuntime(
	completeImpl: ModelRuntime["completeSimple"],
	models: Record<string, TitleModel> = {},
): ModelRuntime {
	return {
		getModel: (provider: string, id: string) => models[`${provider}/${id}`],
		completeSimple: completeImpl,
	} as unknown as ModelRuntime;
}

describe("resolveTitleModel", () => {
	it("splits ARGON_TITLE_MODEL on the first slash and never falls back on invalid or missing model", () => {
		const captured = makeModel({ provider: "openai", id: "gpt-4o" });
		const explicit = makeModel({ provider: "openrouter", id: "anthropic/claude-3-haiku" });
		const runtime = makeFakeRuntime(vi.fn(), {
			"openrouter/anthropic/claude-3-haiku": explicit,
		});

		expect(resolveTitleModel(runtime, captured, "openrouter/anthropic/claude-3-haiku")).toEqual({
			ok: true,
			model: explicit,
			source: "explicit",
		});

		expect(resolveTitleModel(runtime, captured, "invalid-format")).toEqual({
			ok: false,
			reason: "invalid_config",
			route: "invalid-format",
		});

		expect(resolveTitleModel(runtime, captured, "openai/non-existent")).toEqual({
			ok: false,
			reason: "model_not_found",
			route: "openai/non-existent",
		});

		expect(resolveTitleModel(runtime, captured, undefined)).toEqual({
			ok: true,
			model: captured,
			source: "captured",
		});
	});
});

describe("lowestReasoningLevel", () => {
	it("returns undefined for non-reasoning models and lowest supported level for reasoning models", () => {
		expect(lowestReasoningLevel(makeModel({ reasoning: false }))).toBeUndefined();
		expect(lowestReasoningLevel(makeModel({ reasoning: true }))).toBe("minimal");
		expect(
			lowestReasoningLevel(
				makeModel({
					reasoning: true,
					thinkingLevelMap: { minimal: null, low: "low" },
				}),
			),
		).toBe("low");
	});
});

describe("parseTitleOutput", () => {
	it("accepts clean single-line titles and strips quotes and trailing punctuation", () => {
		expect(
			parseTitleOutput({ stopReason: "stop", content: [{ type: "text", text: '  "侧栏刷新异常排查。"  ' }] }),
		).toEqual({
			ok: true,
			title: "侧栏刷新异常排查",
		});
		expect(
			parseTitleOutput({ stopReason: "stop", content: [{ type: "text", text: "「Fix sidebar refresh」!" }] }),
		).toEqual({
			ok: true,
			title: "Fix sidebar refresh",
		});
	});

	it("rejects truncated, errored, aborted, empty, multi-line, code-block, and overlong outputs", () => {
		expect(parseTitleOutput({ stopReason: "length", content: [{ type: "text", text: "Partial" }] })).toEqual({
			ok: false,
			category: "truncated",
			stopReason: "length",
		});
		expect(parseTitleOutput({ stopReason: "error", content: [{ type: "text", text: "Err" }] }).ok).toBe(false);
		expect(parseTitleOutput({ stopReason: "aborted", content: [{ type: "text", text: "Aborted" }] }).ok).toBe(false);
		expect(parseTitleOutput({ stopReason: "stop", content: [{ type: "text", text: "" }] }).ok).toBe(false);
		expect(parseTitleOutput({ stopReason: "stop", content: [{ type: "text", text: "Line 1\nLine 2" }] }).ok).toBe(
			false,
		);
		expect(parseTitleOutput({ stopReason: "stop", content: [{ type: "text", text: "```ts\ncode\n```" }] }).ok).toBe(
			false,
		);
		expect(parseTitleOutput({ stopReason: "stop", content: [{ type: "text", text: "a".repeat(49) }] }).ok).toBe(false);
	});
});

describe("AutoTitleController", () => {
	const success = { stopReason: "stop", content: [{ type: "text", text: "New title" }] };
	function setup(complete: ModelRuntime["completeSimple"]) {
		const onTitle = vi.fn(() => true);
		const controller = new AutoTitleController({
			runtime: makeFakeRuntime(complete),
			sessionId: "test",
			getOverride: () => undefined,
			onTitle,
		});
		return { controller, onTitle };
	}

	it("does not reuse a previous branch's route after editing the first prompt", async () => {
		const complete = vi.fn().mockResolvedValue(success);
		const { controller, onTitle } = setup(complete);
		controller.onMainRequestModel("old", makeModel());
		controller.onFirstUserMessage("old", "first");
		controller.syncBranch(undefined, false);
		controller.onFirstUserMessage("new", "edited");
		expect(complete).toHaveBeenCalledTimes(1);
		const next = makeModel({ id: "updated" });
		controller.onMainRequestModel("new", next);
		await vi.runAllTimersAsync();
		expect(complete.mock.calls[1]?.[0]).toBe(next);
		expect(onTitle).toHaveBeenCalledTimes(1);
	});

	it.each(["429", "503", "network error", "403"])("classifies SDK error messages: %s", async (errorMessage) => {
		const complete = vi
			.fn()
			.mockResolvedValueOnce({ stopReason: "error", errorMessage, content: [] })
			.mockResolvedValue(success);
		const { controller } = setup(complete);
		controller.onMainRequestModel("a", makeModel());
		controller.onFirstUserMessage("a", "first");
		await vi.runAllTimersAsync();
		expect(complete).toHaveBeenCalledTimes(errorMessage === "403" ? 1 : 2);
	});

	it.each([true, false])("enforces deadline even when provider handles cancellation: %s", async (cooperative) => {
		const late = Promise.withResolvers<unknown>();
		const complete = vi
			.fn()
			.mockImplementationOnce((_model, _ctx, { signal }) => {
				if (cooperative) signal.addEventListener("abort", () => late.resolve({ stopReason: "aborted", content: [] }));
				return late.promise;
			})
			.mockResolvedValue(success);
		const { controller, onTitle } = setup(complete);
		controller.onMainRequestModel("a", makeModel());
		controller.onFirstUserMessage("a", "first");
		await vi.advanceTimersByTimeAsync(17000);
		expect(complete).toHaveBeenCalledTimes(2);
		late.resolve(success);
		await vi.runAllTimersAsync();
		expect(onTitle).toHaveBeenCalledTimes(1);
	});
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("triggers asynchronously once first user message and main route are known, without assistant text", async () => {
		const completeSimple = vi.fn().mockResolvedValue({
			stopReason: "stop",
			content: [{ type: "text", text: "Fix sidebar refresh" }],
		});
		const runtime = makeFakeRuntime(completeSimple);
		const applied: string[] = [];
		const controller = new AutoTitleController({
			runtime,
			sessionId: "s1",
			getOverride: () => undefined,
			onTitle: (title) => {
				applied.push(title);
				return true;
			},
		});

		controller.onFirstUserMessage("entry-1", "Please help me fix the sidebar refresh bug");
		expect(completeSimple).not.toHaveBeenCalled();

		const mainModel = makeModel({ provider: "anthropic", id: "claude-sonnet-4-5", reasoning: true });
		controller.onMainRequestModel("entry-1", mainModel);
		await vi.runAllTimersAsync();

		expect(completeSimple).toHaveBeenCalledTimes(1);
		const [, context, options] = completeSimple.mock.calls[0]!;
		expect(context.messages).toHaveLength(1);
		expect(context.messages[0].content[0]).toEqual({
			type: "text",
			text: "<user_request>\nPlease help me fix the sidebar refresh bug\n</user_request>",
		});
		expect(options?.maxTokens).toBe(512);
		expect(options?.reasoning).toBe("minimal");
		expect(applied).toEqual(["Fix sidebar refresh"]);
	});

	it("starts immediately with explicit ARGON_TITLE_MODEL without waiting for main route", async () => {
		const explicit = makeModel({ provider: "openai", id: "gpt-4o-mini", reasoning: false });
		const completeSimple = vi.fn().mockResolvedValue({
			stopReason: "stop",
			content: [{ type: "text", text: "Explicit Route Title" }],
		});
		const runtime = makeFakeRuntime(completeSimple, { "openai/gpt-4o-mini": explicit });
		const applied: string[] = [];
		const controller = new AutoTitleController({
			runtime,
			sessionId: "s2",
			getOverride: () => "openai/gpt-4o-mini",
			onTitle: (title) => {
				applied.push(title);
				return true;
			},
		});

		controller.onFirstUserMessage("entry-1", "Hello");
		await vi.runAllTimersAsync();

		expect(completeSimple).toHaveBeenCalledTimes(1);
		expect(completeSimple.mock.calls[0]![0]).toBe(explicit);
		expect(completeSimple.mock.calls[0]![2]?.maxTokens).toBe(256);
		expect(applied).toEqual(["Explicit Route Title"]);
	});

	it("retries once on 5xx/timeout and stops after 2 attempts; does not retry 403", async () => {
		const completeSimple = vi
			.fn()
			.mockRejectedValueOnce(Object.assign(new Error("Service Unavailable"), { status: 503 }))
			.mockResolvedValueOnce({
				stopReason: "stop",
				content: [{ type: "text", text: "Recovered Title" }],
			});
		const runtime = makeFakeRuntime(completeSimple);
		const applied: string[] = [];
		const controller = new AutoTitleController({
			runtime,
			sessionId: "s3",
			getOverride: () => undefined,
			onTitle: (title) => {
				applied.push(title);
				return true;
			},
		});

		controller.onMainRequestModel("entry-1", makeModel());
		controller.onFirstUserMessage("entry-1", "Retry test");
		await vi.runAllTimersAsync();

		expect(completeSimple).toHaveBeenCalledTimes(2);
		expect(applied).toEqual(["Recovered Title"]);

		const forbiddenMock = vi.fn().mockRejectedValue(Object.assign(new Error("Forbidden"), { status: 403 }));
		const c2 = new AutoTitleController({
			runtime: makeFakeRuntime(forbiddenMock),
			sessionId: "s4",
			getOverride: () => undefined,
			onTitle: () => true,
		});
		c2.onMainRequestModel("entry-2", makeModel());
		c2.onFirstUserMessage("entry-2", "No retry on 403");
		await vi.runAllTimersAsync();
		expect(forbiddenMock).toHaveBeenCalledTimes(1);
	});

	it("deduplicates by entryId and cancels in-flight/backoff on manual rename or branch switch", async () => {
		const completeSimple = vi.fn().mockImplementation(
			(_model, _ctx, opts) =>
				new Promise((_resolve, reject) => {
					opts?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
				}),
		);
		const runtime = makeFakeRuntime(completeSimple);
		const applied: string[] = [];
		const controller = new AutoTitleController({
			runtime,
			sessionId: "s5",
			getOverride: () => undefined,
			onTitle: (title) => {
				applied.push(title);
				return true;
			},
		});

		controller.onMainRequestModel("entry-1", makeModel());
		controller.onFirstUserMessage("entry-1", "First message");
		controller.onFirstUserMessage("entry-1", "First message");
		expect(completeSimple).toHaveBeenCalledTimes(1);

		controller.cancel("manual_rename");
		await vi.runAllTimersAsync();
		expect(applied).toEqual([]);
	});
});
