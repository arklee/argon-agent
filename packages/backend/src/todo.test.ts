import { describe, expect, it } from "vitest";
import { createTodoExtension, TODO_ENTRY, type TodoState } from "./todo.ts";

function harness(initialEntries: { type: string; customType?: string; data?: unknown }[] = []) {
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const eventListeners = new Map<string, ((...args: unknown[]) => void)[]>();
	const emitted: { event: string; payload: unknown }[] = [];
	const appended: { customType: string; data: unknown }[] = [];
	let registeredTool:
		| { execute: (id: string, params: unknown) => Promise<{ content: { text: string }[]; details: TodoState }> }
		| undefined;
	let serveHandle: ((method: string, params?: unknown) => unknown) | undefined;

	const pi = {
		on(event: string, fn: (...args: unknown[]) => unknown) {
			handlers.set(event, fn);
		},
		events: {
			on(event: string, fn: (...args: unknown[]) => void) {
				const list = eventListeners.get(event) ?? [];
				list.push(fn);
				eventListeners.set(event, list);
			},
			emit(event: string, payload: unknown) {
				emitted.push({ event, payload });
				if (event === "argon:ui:serve") {
					serveHandle = (payload as { handle: (m: string, p?: unknown) => unknown }).handle;
				}
			},
		},
		appendEntry(customType: string, data: unknown) {
			appended.push({ customType, data });
		},
		registerTool(def: typeof registeredTool) {
			registeredTool = def;
		},
	};

	const ext = createTodoExtension();
	if (typeof ext === "function") ext(pi as never);
	else ext.factory(pi as never);
	const ctx = {
		sessionManager: {
			getBranch: () => initialEntries,
			getEntries: () => initialEntries,
		},
	};

	return {
		triggerSessionStart: () => handlers.get("session_start")?.({}, ctx),
		execute: (params: unknown) => registeredTool!.execute("call-1", params),
		callUi: (method: string) => serveHandle!(method),
		emitted,
		appended,
	};
}

describe("builtin:todo", () => {
	it("updates plan, persists custom entry, and emits UI state", async () => {
		const h = harness();
		h.triggerSessionStart();
		const res = await h.execute({
			explanation: "Step by step",
			plan: [
				{ step: "Inspect", status: "completed" },
				{ step: "Implement", status: "in_progress" },
				{ step: "Verify", status: "pending" },
			],
		});
		expect(res.content[0]?.text).toContain("1/3 completed");
		expect(h.appended).toHaveLength(1);
		expect(h.appended[0]?.customType).toBe(TODO_ENTRY);
		const lastState = h.emitted.filter((e) => e.event === "argon:ui:state").at(-1)?.payload as {
			namespace: string;
			state: TodoState;
		};
		expect(lastState.namespace).toBe("builtin:todo");
		expect(lastState.state.items).toHaveLength(3);
	});

	it("rejects more than one in_progress step", async () => {
		const h = harness();
		await expect(
			h.execute({
				plan: [
					{ step: "A", status: "in_progress" },
					{ step: "B", status: "in_progress" },
				],
			}),
		).rejects.toThrow("At most one step can be in_progress");
	});

	it("restores from session entries and clears via UI serve", () => {
		const saved: TodoState = {
			items: [{ step: "Task 1", status: "completed" }],
			updatedAt: 123,
		};
		const h = harness([{ type: "custom", customType: TODO_ENTRY, data: saved }]);
		h.triggerSessionStart();
		const restored = h.emitted.filter((e) => e.event === "argon:ui:state").at(-1)?.payload as {
			state: TodoState | undefined;
		};
		expect(restored.state?.items[0]?.step).toBe("Task 1");

		const res = h.callUi("clear");
		expect(res).toEqual({ ok: true });
		const cleared = h.emitted.filter((e) => e.event === "argon:ui:state").at(-1)?.payload as {
			state: TodoState | undefined;
		};
		expect(cleared.state).toBeUndefined();
	});
});
