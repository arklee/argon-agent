import {
	type AskPrompt,
	applySessionEvent,
	createEmptySessionState,
	type Interaction,
	type SessionEvent,
} from "@argon/shared";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createAskExtension } from "../src/ask.ts";
import { legacyAskFrame, legacyAskInteraction } from "../src/ask-compat.ts";
import { validateAskResponse } from "../src/ask-response.ts";
import { InteractionBroker } from "../src/interactions.ts";

const prompts: AskPrompt[] = [
	{
		id: "q1",
		title: "Which?",
		multiple: false,
		choices: [
			{ id: "c1", label: "One" },
			{ id: "c2", label: "Two" },
		],
	},
	{
		id: "q2",
		title: "Which ones?",
		multiple: true,
		choices: [
			{ id: "c1", label: "A" },
			{ id: "c2", label: "B" },
		],
	},
	{ id: "q3", title: "Details?", multiple: false, choices: [] },
];
const valid = {
	answers: [
		{ id: "q1", selections: ["c2"] },
		{ id: "q2", selections: ["c1", "c2"], text: " extra " },
		{ id: "q3", selections: [], text: "My answer" },
	],
};
function setup() {
	let state = createEmptySessionState({ sessionId: "s", cwd: "/project" });
	const events: SessionEvent[] = [];
	const emit = (e: SessionEvent) => {
		events.push(e);
		state = applySessionEvent(state, e);
	};
	const broker = new InteractionBroker({
		onRequested: (interaction) => emit({ type: "interaction_requested", interaction }),
		onResolved: (interactionId) => emit({ type: "interaction_resolved", interactionId }),
	});
	return { broker, events, state: () => state };
}

describe("ask answers", () => {
	it("accepts all question types, trims text and normalizes question order", () => {
		expect(validateAskResponse(prompts, { answers: [...valid.answers].reverse() })).toEqual({
			answers: [valid.answers[0], { ...valid.answers[1], text: "extra" }, valid.answers[2]],
		});
		expect(
			validateAskResponse([prompts[0]!], { answers: [{ id: "q1", selections: [], text: "Something else" }] }),
		).toMatchObject({ answers: [{ text: "Something else" }] });
	});
	it.each([
		null,
		{},
		{ answers: [] },
		{ confirmed: true },
		{ value: "not json" },
		{ answers: [valid.answers[0], valid.answers[0], valid.answers[2]] },
		{ answers: [{ id: "unknown", selections: [] }, ...valid.answers.slice(1)] },
		{ answers: [{ id: "q1", selections: ["c1", "c2"] }, ...valid.answers.slice(1)] },
		{ answers: [{ id: "q1", selections: ["unknown"] }, ...valid.answers.slice(1)] },
		{ answers: [{ id: "q1", selections: ["c1", "c1"] }, ...valid.answers.slice(1)] },
		{ answers: [{ id: "q1", selections: [], text: " " }, ...valid.answers.slice(1)] },
		{ answers: [{ id: "q1", selections: [], text: 5 }, ...valid.answers.slice(1)] },
	])("rejects malformed answers without consuming the pending interaction: %j", async (input) => {
		const { broker } = setup();
		const pending = broker.request({ kind: "ask", toolCallId: "call", prompts }, { fallback: { cancelled: true } });
		const id = broker.list()[0]!.id;
		expect(() => broker.respond(id, input as never)).toThrow("Invalid ask answer");
		expect(broker.list()).toHaveLength(1);
		expect(broker.respond(id, valid)).toBe(true);
		expect(broker.respond(id, valid)).toBe(false);
		await expect(pending).resolves.toMatchObject({ answers: expect.any(Array) });
	});
	it("retains questions in snapshots/replay and accepts an answer after clients reconnect", async () => {
		const { broker, events, state } = setup();
		const pending = broker.request({ kind: "ask", toolCallId: "call", prompts }, { fallback: { cancelled: true } });
		const before = state();
		const restored = JSON.parse(JSON.stringify(before));
		const replayed = events.reduce(applySessionEvent, createEmptySessionState({ sessionId: "s", cwd: "/project" }));
		expect(replayed.pendingInteractions).toEqual(restored.pendingInteractions);
		broker.respond(restored.pendingInteractions[0].id, valid);
		await pending;
		expect(state().pendingInteractions).toEqual([]);
		expect(before.pendingInteractions).toHaveLength(1);
	});
	it.each(["user", "abort", "shutdown", "already aborted"])("cancels via %s", async (reason) => {
		const { broker, events } = setup();
		const controller = new AbortController();
		if (reason === "already aborted") controller.abort();
		const pending = broker.request(
			{ kind: "ask", toolCallId: "call", prompts },
			{ signal: controller.signal, fallback: { cancelled: true } },
		);
		if (reason === "user") broker.respond(broker.list()[0]!.id, { cancelled: true });
		if (reason === "abort") controller.abort();
		if (reason === "shutdown") broker.cancelAll();
		await expect(pending).resolves.toEqual({ cancelled: true });
		expect(broker.list()).toEqual([]);
		expect(events).toHaveLength(reason === "already aborted" ? 0 : 2);
	});
});

it("registers a sequential tool, waits, and returns question/answer history", async () => {
	const { broker } = setup();
	const registerTool = vi.fn<ExtensionAPI["registerTool"]>();
	const extension = createAskExtension(() => broker);
	if (typeof extension === "function") throw new Error("Expected named built-in extension");
	await extension.factory({ registerTool } as unknown as ExtensionAPI);
	const tool = registerTool.mock.calls[0]![0];
	expect(tool.executionMode).toBe("sequential");
	const pending = tool.execute(
		"call",
		{ prompts: prompts.map(({ id: _id, ...p }) => p) },
		undefined,
		undefined,
		{} as ExtensionToolContext,
	);
	expect(broker.list()).toHaveLength(1);
	broker.respond(broker.list()[0]!.id, valid);
	await expect(pending).resolves.toMatchObject({
		content: [
			{
				type: "text",
				text: "Which?\nSelected options: Two\n\nWhich ones?\nSelected options: A, B\nUser text: extra\n\nDetails?\nUser text: My answer",
			},
		],
		details: { answers: expect.any(Array), prompts },
	});
	const cancelled = tool.execute(
		"cancel",
		{ prompts: [{ title: "Continue?" }] },
		undefined,
		undefined,
		{} as ExtensionToolContext,
	);
	broker.cancelAll();
	await expect(cancelled).resolves.toMatchObject({ details: { cancelled: true } });
});

it("downgrades legacy live events, snapshots and replay without mutating canonical state", () => {
	const interaction: Interaction = { kind: "ask", id: "i", toolCallId: "call", createdAt: 1, prompts };
	const editor = legacyAskInteraction(interaction);
	expect(editor).toMatchObject({ kind: "editor", id: "i" });
	expect(validateAskResponse(prompts, { value: JSON.stringify(valid) })).toMatchObject({ answers: expect.any(Array) });
	const envelope = { sessionId: "s", seq: 7, event: { type: "interaction_requested" as const, interaction } };
	expect(legacyAskFrame({ kind: "session_event", envelope })).toMatchObject({
		envelope: { seq: 7, event: { interaction: editor } },
	});
	const state = { ...createEmptySessionState({ sessionId: "s", cwd: "/" }), pendingInteractions: [interaction] };
	for (const result of [{ state, seq: 7 }, { snapshot: { state, seq: 7 } }, { events: [envelope] }]) {
		const frame = legacyAskFrame({ kind: "response", id: "r", ok: true, result });
		expect(JSON.stringify(frame)).toContain('"kind":"editor"');
		expect(JSON.stringify(frame)).not.toContain('"kind":"ask"');
	}
	expect(
		legacyAskFrame({ kind: "session_event", envelope: { sessionId: "s", seq: 8, event: { type: "reset", state } } }),
	).toMatchObject({ envelope: { event: { state: { pendingInteractions: [editor] } } } });
	expect(state.pendingInteractions[0]!.kind).toBe("ask");
});

it("keeps authored answers and notes distinct, without treating notes or compatibility text as an answer", () => {
	const answers = [
		{ id: "q1", selections: [], customAnswer: " Environment ", notes: " No Git ", text: "legacy fallback" },
		{ id: "q2", selections: ["c1"], customAnswer: " C ", notes: " Optional " },
		{ id: "q3", selections: [], customAnswer: " Details " },
	];
	expect(validateAskResponse(prompts, { answers })).toEqual({
		answers: [
			{ id: "q1", selections: [], customAnswer: "Environment", notes: "No Git" },
			{ id: "q2", selections: ["c1"], customAnswer: "C", notes: "Optional" },
			{ id: "q3", selections: [], customAnswer: "Details" },
		],
	});
	for (const answer of [
		{ id: "q1", selections: [], notes: "Only a note", text: "legacy fallback" },
		{ id: "q1", selections: ["c1"], customAnswer: "Another answer" },
		{ id: "q1", selections: ["c1"], notes: 42 },
		{ id: "q1", selections: [], customAnswer: " " },
	])
		expect(() => validateAskResponse([prompts[0]!], { answers: [answer] })).toThrow("Invalid ask answer");
});

it("labels choices, custom answers and notes explicitly in model-visible tool results", async () => {
	const { broker } = setup();
	const registerTool = vi.fn<ExtensionAPI["registerTool"]>();
	const extension = createAskExtension(() => broker);
	if (typeof extension === "function") throw new Error("Expected named extension");
	await extension.factory({ registerTool } as unknown as ExtensionAPI);
	const tool = registerTool.mock.calls[0]![0];
	const pending = tool.execute(
		"call",
		{ prompts: [{ title: "Features?", multiple: true, choices: [{ label: "Search" }] }] },
		undefined,
		undefined,
		{} as ExtensionToolContext,
	);
	broker.respond(broker.list()[0]!.id, {
		answers: [{ id: "q1", selections: ["c1"], customAnswer: "Export", notes: "Offline only" }],
	});
	await expect(pending).resolves.toMatchObject({
		content: [{ text: "Features?\nSelected options: Search\nOther answer: Export\nAdditional notes: Offline only" }],
	});
});
