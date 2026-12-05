import type { ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export type TodoStatus = "pending" | "in_progress" | "completed";

export interface TodoItem {
	step: string;
	status: TodoStatus;
}

export interface TodoState {
	items: TodoItem[];
	explanation?: string;
	updatedAt: number;
}

export const TODO_ENTRY = "argon.todo";
const NAMESPACE = "builtin:todo";

function readTodoFromSession(ctx: Pick<ExtensionContext, "sessionManager">): TodoState | undefined {
	const entries = ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== "custom" || entry.customType !== TODO_ENTRY) continue;
		const data = entry.data as Partial<TodoState> | null | undefined;
		if (!data || !Array.isArray(data.items) || data.items.length === 0) return undefined;
		return {
			items: data.items,
			...(typeof data.explanation === "string" && data.explanation ? { explanation: data.explanation } : {}),
			updatedAt: typeof data.updatedAt === "number" ? data.updatedAt : Date.now(),
		};
	}
	return undefined;
}

export function createTodoExtension(): InlineExtension {
	return {
		name: "todo",
		builtin: true,
		replaceable: true,
		factory(pi) {
			let current: TodoState | undefined;

			const publish = (state: TodoState | undefined) => {
				current = state;
				pi.events.emit("argon:ui:state", { namespace: NAMESPACE, state });
			};

			const syncFromSession = (ctx: ExtensionContext) => {
				publish(readTodoFromSession(ctx));
			};

			pi.on("session_start", (_event, ctx) => syncFromSession(ctx));
			pi.on("session_tree", (_event, ctx) => syncFromSession(ctx));

			pi.events.on("argon:ui:hello", () => {
				pi.events.emit("argon:ui:state", { namespace: NAMESPACE, state: current });
			});

			pi.events.emit("argon:ui:serve", {
				namespace: NAMESPACE,
				handle(method: string) {
					if (method === "clear") {
						const empty: TodoState = { items: [], updatedAt: Date.now() };
						pi.appendEntry(TODO_ENTRY, empty);
						publish(undefined);
						return { ok: true };
					}
					throw new Error(`Unknown method: ${method}`);
				},
			});

			pi.registerTool({
				name: "update_plan",
				label: "Update Plan",
				description:
					"Update the task todo/plan checklist. Provide an optional explanation and the full list of steps, each with status 'pending', 'in_progress', or 'completed'. At most one step may be 'in_progress' at a time.",
				promptSnippet: "Track multi-step task progress with a visible checklist",
				promptGuidelines: [
					"For multi-step tasks, use update_plan to maintain a clear checklist of steps. Keep at most one step in_progress at a time, and mark steps completed promptly as you finish them.",
				],
				parameters: Type.Object(
					{
						explanation: Type.Optional(Type.String({ maxLength: 2000 })),
						plan: Type.Array(
							Type.Object(
								{
									step: Type.String({ minLength: 1, maxLength: 1000 }),
									status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")]),
								},
								{ additionalProperties: false },
							),
							{ minItems: 1, maxItems: 50 },
						),
					},
					{ additionalProperties: false },
				),
				async execute(_toolCallId, params) {
					const items: TodoItem[] = params.plan.map((item) => ({
						step: item.step.trim(),
						status: item.status,
					}));
					if (items.some((item) => !item.step)) {
						throw new Error("Plan step text must not be blank.");
					}
					const inProgressCount = items.filter((item) => item.status === "in_progress").length;
					if (inProgressCount > 1) {
						throw new Error("At most one step can be in_progress at a time.");
					}
					const state: TodoState = {
						items,
						...(params.explanation?.trim() ? { explanation: params.explanation.trim() } : {}),
						updatedAt: Date.now(),
					};
					pi.appendEntry(TODO_ENTRY, state);
					publish(state);

					const completed = items.filter((item) => item.status === "completed").length;
					const active = items.find((item) => item.status === "in_progress");
					const summary = active
						? `Plan updated (${completed}/${items.length} completed, active: ${active.step}).`
						: `Plan updated (${completed}/${items.length} completed).`;
					return {
						content: [{ type: "text", text: summary }],
						details: state,
					};
				},
			});
		},
	};
}
