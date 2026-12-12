import type { GoalState } from "@argon/shared";
import type { ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const ENTRY = "argon.goal";
const NAMESPACE = "builtin:goal";
const MAX_TURNS = 20;
const USAGE = "/goal [--tokens N] <objective> | pause | resume [--tokens N] | edit | complete | clear";

function reminder(goal: GoalState, attempt: number) {
	return {
		customType: "argon.goal.reminder",
		display: false,
		content: [
			"Continue the user's active goal. Keep its full scope and work from current evidence. Respect newer user instructions and all permission limits.",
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
			let usedTool = false;
			let needsReset = false;
			const publish = () => pi.events.emit("argon:ui:state", { namespace: NAMESPACE, state: goal });
			const save = (next: GoalState | undefined) => {
				pi.appendEntry(ENTRY, next ?? null);
				goal = next;
				publish();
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
					if (status === "blocked" && attempt < 3)
						throw new Error("Check for safe alternatives before reporting a persistent blocker.");
					save({ ...goal, status });
					return result();
				},
			});
			if (!host) return;

			const restore = (ctx: ExtensionContext) => {
				const branch = ctx.sessionManager.getBranch();
				const entry = branch.findLast((e) => e.type === "custom" && e.customType === ENTRY);
				const lastNotice = branch.findLast(
					(e) =>
						e.type === "custom_message" &&
						(e.customType === "argon.goal.reminder" || e.customType === "argon.goal.inactive"),
				);
				needsReset = lastNotice?.type === "custom_message" && lastNotice.customType === "argon.goal.reminder";
				const saved = entry?.type === "custom" ? (entry.data as GoalState | null) : undefined;
				// Opening a session or navigating history must never authorize new requests.
				goal = saved?.status === "active" ? { ...saved, status: "paused" } : (saved ?? undefined);
				publish();
			};
			pi.on("session_start", (_event, ctx) => restore(ctx));
			pi.on("session_tree", (_event, ctx) => restore(ctx));
			pi.events.on("argon:ui:hello", publish);

			const start = async (next: GoalState, text: string, ctx: ExtensionContext) => {
				if (!ctx.isIdle() || goal?.status === "active") throw new Error("Pause the current run first.");
				if (!pi.getActiveTools().includes("update_goal")) throw new Error("Enable update_goal before starting a goal.");
				if (next.budget && next.tokens >= next.budget)
					throw new Error("Increase the total budget: /goal resume --tokens N");
				attempt = 1;
				idleTurns = 0;
				usedTool = false;
				save(next);
				try {
					if ((await host.start(text)) !== "started") throw new Error("Goal prompt did not start.");
				} catch (error) {
					if (goal === next) save({ ...next, status: "paused" });
					throw error;
				}
			};

			pi.registerCommand("goal", {
				description: `Set or view a long-running goal. ${USAGE}`,
				getArgumentCompletions(prefix) {
					if (!goal) return null;
					const actions =
						goal.status === "active"
							? ["pause", "complete", "clear"]
							: goal.status === "complete"
								? ["edit", "clear"]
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
					if (["pause", "complete", "clear", "edit", "resume"].includes(input) && !current) throw new Error(USAGE);
					if (input === "clear" || input === "pause" || input === "complete") {
						if (!current || (input === "pause" && current.status !== "active")) return;
						save(input === "clear" ? undefined : { ...current, status: input === "pause" ? "paused" : "complete" });
						if (current.status === "active") await host.abort();
						return;
					}
					if (!ctx.isIdle() || current?.status === "active") throw new Error("Pause the current run first.");
					const resume = /^resume(?:\s+--tokens\s+(\d+))?$/.exec(input);
					if (resume) {
						if (!current || current.status === "complete") throw new Error(USAGE);
						const budget = resume[1] ? Number(resume[1]) : current.budget;
						if (budget !== undefined && (!Number.isSafeInteger(budget) || budget <= 0)) throw new Error(USAGE);
						await start({ ...current, turns: current.turns + 1, status: "active", budget }, `/goal ${input}`, ctx);
						return;
					}
					if (input === "edit" && current) {
						const objective = (await ctx.ui.editor("Edit goal", current.objective))?.trim();
						if (objective && goal === current) save({ ...current, objective, status: "paused" });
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
					await start({ objective, status: "active", tokens: 0, turns: 1, budget }, `/goal ${draft}`, ctx);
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
			pi.on("message_end", ({ message }) => {
				if (goal?.status !== "active" || message.role !== "assistant") return;
				const { input, output, cacheWrite } = message.usage;
				goal = { ...goal, tokens: goal.tokens + input + output + cacheWrite };
				publish();
			});
			pi.on("tool_execution_end", ({ toolName, isError }) => {
				if (!isError && toolName !== "get_goal" && toolName !== "update_goal") usedTool = true;
			});
			pi.on("turn_end", (event, ctx) => {
				// A tool loop can make many requests without reaching agent_before_settle.
				if (goal?.status !== "active" || !goal.budget || goal.tokens < goal.budget) return;
				save({ ...goal, status: "budget_limited" });
				if (event.toolResults.length) ctx.abort();
			});
			// pi reaches this boundary only after retries, compaction and queued work.
			// Append to earlier proposals; don't start a second run or synthesize user messages.
			pi.on("agent_before_settle", (event, ctx) => {
				if (goal?.status !== "active" || event.outcome !== "completed" || event.continue || ctx.hasPendingMessages())
					return;
				idleTurns = usedTool ? 0 : idleTurns + 1;
				usedTool = false;
				if (idleTurns >= 3) return save({ ...goal, status: "blocked" });
				if (attempt >= MAX_TURNS) return save({ ...goal, status: "turn_limited" });
				attempt++;
				save({ ...goal, turns: goal.turns + 1 });
				return { entries: [...event.entries, { type: "custom_message", ...reminder(goal, attempt) }], continue: true };
			});
			pi.on("agent_settled", () => {
				// Includes explicit stop, final provider errors and suppressed continuations.
				if (goal?.status === "active") save({ ...goal, status: "paused" });
			});
		},
	};
}
