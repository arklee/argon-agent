import { createHash, randomUUID } from "node:crypto";
import type { GoalState } from "@argon/shared";
import type { ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const ENTRY = "argon.goal";
const CHECKPOINT = "argon.goal.usage";
const NAMESPACE = "builtin:goal";
const MAX_TURNS = 20;
const USAGE = "/goal [--tokens N] <objective> | pause | resume [--tokens N] | edit | complete | clear";

function reminder(goal: GoalState, attempt: number) {
	return {
		customType: "argon.goal.reminder",
		display: false,
		content: [
			"Continue the user's active goal. This objective replaces earlier goal objectives. Keep useful work, follow newer user instructions and respect all permission limits.",
			`Objective: ${JSON.stringify(goal.objective)}`,
			`Goal turn ${attempt} of ${MAX_TURNS} before automatic pause. Non-cached tokens used: ${goal.tokens}${goal.budget ? ` / ${goal.budget}` : ""}.`,
			"Verify each requirement before calling update_goal with status complete, then report the evidence. Ending a response without updating the goal will trigger another turn.",
			"If the same obstacle prevents progress for three consecutive goal turns, call update_goal with status blocked and explain what is needed. Do not repeat failed actions or bypass a denial. Use paused if the user asks to stop.",
		].join("\n"),
	};
}

interface GoalHost {
	start(text: string): Promise<"started" | "handled" | "queued">;
	abort(): Promise<void>;
	isIdle(): boolean;
}

export function createGoalExtension(host?: GoalHost): InlineExtension {
	return {
		name: "goal",
		builtin: true,
		replaceable: true,
		factory(pi) {
			let goal: GoalState | undefined;
			let attempt = 0;
			let idleTurns = 0;
			let previousProgress: string | undefined;
			let progress = createHash("sha256");
			let activeSince: number | undefined;
			let pendingEdit = false;
			let failure: "error" | "quota" | undefined;
			let needsReset = false;
			// UI-only token: never persist it or expose it to the model. Restoring a branch invalidates open edits.
			let actionRevision: string | undefined;
			const publish = (invalidate = true) => {
				if (invalidate) actionRevision = goal ? randomUUID() : undefined;
				pi.events.emit("argon:ui:state", {
					namespace: NAMESPACE,
					state: goal && { ...goal, actionRevision, liveEdit: true },
				});
			};
			const save = (next: GoalState | undefined, mode: "mutation" | "usage" | "turn" = "mutation") => {
				if (next && activeSince !== undefined) {
					const now = Date.now();
					next = { ...next, elapsedMs: (next.elapsedMs ?? 0) + Math.max(0, now - activeSince) };
					activeSince = now;
				}
				// Checkpoint each provider response without copying a long objective for every tool call.
				if (next && mode === "usage") pi.appendEntry(CHECKPOINT, { tokens: next.tokens, elapsedMs: next.elapsedMs });
				else pi.appendEntry(ENTRY, next ?? null);
				goal = next;
				publish(mode === "mutation");
			};
			// Context-inheriting subagents need identical tool schemas, never the parent's goal loop.
			const result = () => ({
				content: [{ type: "text" as const, text: JSON.stringify(goal ?? null) }],
				details: goal ?? null,
			});
			pi.registerTool({
				name: "get_goal",
				label: "Get goal",
				description: "Read the current session goal, status and token usage, or null.",
				parameters: Type.Object({}, { additionalProperties: false }),
				async execute() {
					return result();
				},
			});
			pi.registerTool({
				name: "update_goal",
				label: "Update goal",
				description:
					"Only for an active /goal. Mark complete after verifying all requirements, blocked after three turns with the same blocker, or paused on explicit user request.",
				parameters: Type.Object(
					{ status: Type.Union([Type.Literal("complete"), Type.Literal("blocked"), Type.Literal("paused")]) },
					{ additionalProperties: false },
				),
				async execute(_id, { status }) {
					if (goal?.status !== "active") throw new Error("No active goal.");
					if (pendingEdit) throw new Error("The objective changed during this request. Review the updated goal first.");
					if (status === "blocked" && attempt < 3)
						throw new Error("Check for safe alternatives before reporting a persistent blocker.");
					save({
						...goal,
						status,
						stopReason: status === "blocked" ? "blocked" : status === "paused" ? "stopped" : undefined,
					});
					return result();
				},
			});
			if (!host) return;

			const restore = (ctx: ExtensionContext) => {
				const branch = ctx.sessionManager.getBranch();
				const index = branch.findLastIndex((e) => e.type === "custom" && e.customType === ENTRY);
				const entry = branch[index];
				const lastNotice = branch.findLast(
					(e) =>
						e.type === "custom_message" &&
						(e.customType === "argon.goal.reminder" || e.customType === "argon.goal.inactive"),
				);
				needsReset = lastNotice?.type === "custom_message" && lastNotice.customType === "argon.goal.reminder";
				const saved = entry?.type === "custom" ? (entry.data as GoalState | null) : undefined;
				// Opening a session or navigating history must never authorize new requests.
				goal =
					saved?.status === "active" ? { ...saved, status: "paused", stopReason: "restored" } : (saved ?? undefined);
				const usage =
					goal && branch.findLast((e, i) => i > index && e.type === "custom" && e.customType === CHECKPOINT);
				if (goal && usage?.type === "custom") {
					const { tokens, elapsedMs } = usage.data as Pick<GoalState, "tokens" | "elapsedMs">;
					goal = { ...goal, tokens, elapsedMs };
				}
				activeSince = undefined;
				pendingEdit = false;
				publish();
			};
			const registerUi = () => {
				publish(false);
				pi.events.emit("argon:ui:serve", {
					namespace: NAMESPACE,
					handle: async (method: string, params: unknown) => {
						const revision = (params as { expectedRevision?: unknown } | undefined)?.expectedRevision;
						if (revision !== undefined && revision !== actionRevision)
							throw new Error("The goal changed. Review the current goal and try again.");
						if (method === "pause") {
							await pauseGoal();
							return { ok: true };
						}
						if (method === "complete") {
							await completeGoal();
							return { ok: true };
						}
						if (method === "clear") {
							await clearGoal();
							return { ok: true };
						}
						if (method === "resume") {
							if (params !== undefined && (!params || typeof params !== "object" || Array.isArray(params))) {
								throw new Error("Invalid params.");
							}
							const rawBudget = (params as { budget?: unknown } | undefined)?.budget;
							if (
								rawBudget !== undefined &&
								(typeof rawBudget !== "number" || !Number.isSafeInteger(rawBudget) || rawBudget <= 0)
							) {
								throw new Error("Invalid budget.");
							}
							await resumeGoal(rawBudget);
							return { ok: true };
						}
						if (method === "edit") {
							if (!params || typeof params !== "object" || Array.isArray(params)) {
								throw new Error("Invalid params.");
							}
							const { objective } = params as { objective?: unknown };
							if (typeof objective !== "string") throw new Error("Objective must be a non-empty string.");
							editGoal(objective);
							return { ok: true };
						}
						throw new Error(`Unknown method: ${method}`);
					},
				});
			};
			pi.on("session_start", (_event, ctx) => restore(ctx));
			pi.on("session_tree", (_event, ctx) => restore(ctx));
			pi.events.on("argon:ui:hello", registerUi);

			const requireIdle = () => {
				if (!host.isIdle() || goal?.status === "active") throw new Error("Pause the current run first.");
			};
			const start = async (next: GoalState, text: string) => {
				requireIdle();
				if (!pi.getActiveTools().includes("update_goal")) throw new Error("Enable update_goal before starting a goal.");
				if (next.budget && next.tokens >= next.budget)
					throw new Error("Increase the total budget: /goal resume --tokens N");
				attempt = 1;
				idleTurns = 0;
				progress = createHash("sha256");
				previousProgress = undefined;
				pendingEdit = false;
				failure = undefined;
				activeSince = Date.now();
				save({ ...next, stopReason: undefined });
				try {
					if ((await host.start(text)) !== "started") throw new Error("Goal prompt did not start.");
				} catch (error) {
					if (goal?.status === "active") save({ ...goal, status: "paused", stopReason: "error" });
					activeSince = undefined;
					throw error;
				}
			};

			const pauseGoal = async () => {
				const current = goal;
				if (!current) throw new Error(USAGE);
				if (current.status !== "active") return;
				save({ ...current, status: "paused", stopReason: "stopped" });
				await host.abort();
			};

			const completeGoal = async () => {
				const current = goal;
				if (!current) throw new Error(USAGE);
				const wasActive = current.status === "active";
				save({ ...current, status: "complete", stopReason: undefined });
				if (wasActive) await host.abort();
			};

			const clearGoal = async () => {
				const current = goal;
				if (!current) throw new Error(USAGE);
				const wasActive = current.status === "active";
				save(undefined);
				if (wasActive) await host.abort();
			};

			const resumeGoal = async (nextBudget?: number, commandText?: string) => {
				const current = goal;
				if (!current) throw new Error(USAGE);
				const budget = nextBudget ?? current.budget;
				if (budget !== undefined && (!Number.isSafeInteger(budget) || budget <= 0)) throw new Error(USAGE);
				const text = commandText ?? (nextBudget !== undefined ? `/goal resume --tokens ${nextBudget}` : "/goal resume");
				await start({ ...current, turns: current.turns + 1, status: "active", budget }, text);
			};

			const editGoal = (rawObjective: string) => {
				const current = goal;
				if (!current) throw new Error(USAGE);
				const active = current.status === "active";
				if (!active && !host.isIdle()) throw new Error("Wait for the current run to finish.");
				const objective = rawObjective.trim();
				if (!objective) throw new Error("Objective must be a non-empty string.");
				if (current.objective === objective) return;
				const updated = { ...current, objective, stopReason: undefined };
				save({ ...updated, status: active ? "active" : "paused" });
				if (active) {
					pendingEdit = true;
					idleTurns = 0;
					previousProgress = undefined;
					progress = createHash("sha256");
					// Don't split an outstanding tool call from its result or enqueue another run.
					pi.sendMessage(reminder(updated, attempt), { triggerTurn: false });
				}
			};

			pi.registerCommand("goal", {
				description: `Set or view a long-running goal. ${USAGE}`,
				getArgumentCompletions(prefix) {
					if (!goal) return null;
					const actions =
						goal.status === "active"
							? ["pause", "edit", "complete", "clear"]
							: goal.status === "complete"
								? ["resume", "edit", "clear"]
								: ["resume", "edit", "complete", "clear"];
					return actions.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }));
				},
				async handler(args, ctx) {
					const input = args.trim();
					const current = goal;
					if (!input && current) {
						ctx.ui.notify(`${current.status}: ${current.objective}\n${USAGE}`, "info");
						return;
					}
					if (input === "pause") return await pauseGoal();
					if (input === "complete") return await completeGoal();
					if (input === "clear") return await clearGoal();
					if (input === "edit") {
						if (!current) throw new Error(USAGE);
						const revision = actionRevision;
						const objective = (await ctx.ui.editor("Edit goal", current.objective))?.trim();
						if (!objective) return;
						if (actionRevision !== revision) throw new Error("The goal changed. Reopen the editor and try again.");
						editGoal(objective);
						return;
					}
					requireIdle();
					const resume = /^resume(?:\s+--tokens\s+(\d+))?$/.exec(input);
					if (resume) {
						const parsedBudget = resume[1] ? Number(resume[1]) : undefined;
						await resumeGoal(parsedBudget, `/goal ${input}`);
						return;
					}
					const draft = input || (await ctx.ui.editor("Set goal", ""))?.trim();
					if (!draft || goal !== current) return;
					const match = /^--tokens\s+(\d+)\s+([\s\S]+)$/.exec(draft);
					const budget = match ? Number(match[1]) : undefined;
					if (
						(draft.startsWith("--tokens") && !match) ||
						draft.startsWith("resume --tokens") ||
						(budget !== undefined && (!Number.isSafeInteger(budget) || budget <= 0))
					)
						throw new Error(USAGE);
					const objective = match?.[2]?.trim() ?? draft;
					if (
						current &&
						current.status !== "complete" &&
						!(await ctx.ui.confirm("Replace unfinished goal?", current.objective))
					)
						return;
					if (goal !== current) return;
					await start({ objective, status: "active", tokens: 0, turns: 1, budget }, `/goal ${draft}`);
				},
			});

			pi.on("before_agent_start", () => {
				if (goal?.status === "active") {
					needsReset = true;
					return { message: reminder(goal, attempt) };
				}
				// Old reminders remain in pi's context even if the user stopped or cleared the goal.
				if (needsReset) {
					needsReset = false;
					return {
						message: {
							customType: "argon.goal.inactive",
							display: false,
							content:
								"No goal is active. Ignore prior automatic goal continuation reminders and follow the current request.",
						},
					};
				}
			});
			pi.on("context", ({ messages }) => {
				if (!pendingEdit || goal?.status !== "active") return;
				pendingEdit = false;
				// An edit can land after the previous turn flushed its custom messages.
				const updated = reminder(goal, attempt);
				if (
					!messages.some(
						(m) => m.role === "custom" && m.customType === updated.customType && m.content === updated.content,
					)
				)
					return { messages: [...messages, { ...updated, role: "custom", timestamp: Date.now() }] };
			});
			pi.on("message_end", ({ message }) => {
				if (!goal || activeSince === undefined) return;
				// Include the model's final report after update_goal, but not unrelated queued prompts.
				if (message.role === "user" && goal.status !== "active") activeSince = undefined;
				if (message.role !== "assistant" || activeSince === undefined) return;
				// Only explicit quota errors, not transient rate limits or generic HTTP 429s.
				failure =
					message.stopReason !== "error"
						? undefined
						: /insufficient_quota|usage_limit_reached|usage limit reached|quota exceeded|exceeded your current quota/i.test(
									message.errorMessage ?? "",
								)
							? "quota"
							: "error";
				const { input, output, cacheWrite } = message.usage;
				save({ ...goal, tokens: goal.tokens + input + output + cacheWrite }, "usage");
			});
			pi.on("turn_end", (event, ctx) => {
				if (goal?.status !== "active") return;
				// Text-only tasks can progress too. Fingerprint visible work, not unique call IDs,
				// thinking or get_goal (whose token counters change even in a loop).
				if (event.message.role === "assistant") {
					for (const part of event.message.content) if (part.type === "text") progress.update(part.text.trim());
				}
				for (const tool of event.toolResults) {
					if (tool.isError || tool.toolName === "get_goal" || tool.toolName === "update_goal") continue;
					progress.update(tool.toolName);
					for (const part of tool.content) progress.update(part.type === "text" ? part.text : part.data);
				}
				// A tool loop can make many requests without reaching agent_before_settle.
				if (!goal.budget || goal.tokens < goal.budget) return;
				save({ ...goal, status: "budget_limited" });
				if (event.toolResults.length) ctx.abort();
			});
			// pi reaches this boundary only after retries, compaction and queued work.
			// Append to earlier proposals; don't start a second run or synthesize user messages.
			pi.on("agent_before_settle", (event, ctx) => {
				if (goal?.status !== "active" || event.outcome !== "completed" || event.continue || ctx.hasPendingMessages())
					return;
				const fingerprint = progress.digest("hex");
				progress = createHash("sha256");
				idleTurns = fingerprint === previousProgress ? idleTurns + 1 : 1;
				previousProgress = fingerprint;
				if (idleTurns >= 3) return save({ ...goal, status: "blocked", stopReason: "stalled" });
				if (attempt >= MAX_TURNS) return save({ ...goal, status: "turn_limited" });
				attempt++;
				save({ ...goal, turns: goal.turns + 1 }, "turn");
				return { entries: [...event.entries, { type: "custom_message", ...reminder(goal, attempt) }], continue: true };
			});
			pi.on("agent_settled", ({ aborted }) => {
				// Includes explicit stop, final provider errors and suppressed continuations.
				if (goal?.status === "active")
					save({ ...goal, status: "paused", stopReason: aborted ? "stopped" : (failure ?? "stopped") });
				activeSince = undefined;
				pendingEdit = false;
			});
		},
	};
}
