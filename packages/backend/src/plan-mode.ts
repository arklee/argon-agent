import { readFile } from "node:fs/promises";
import type { InteractionResponse, PlanModeState } from "@argon/shared";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const PLAN_MODE_ENTRY = "argon.plan_mode";
export const PLAN_MODE_AVAILABLE_ENTRY = "argon.plan_mode_available";

export function planInstructions(planPath: string): string {
	return `<plan_mode>
Plan Mode is on. The user wants a plan before any change is made.

- The working tree and system are read-only for you. Edits, writes and mutating commands are blocked by the harness; do not try to work around this. The one writable file is the plan file: ${planPath}.
- Explore first. Answer discoverable facts (where code lives, how it behaves, configs, signatures) yourself with read-only tools. For broad searches, run Explore or Plan subagents in parallel.
- Ask only about preferences and tradeoffs that exploration cannot settle. Use the ask tool with 2-4 concrete options and a recommended default. If a question stays unanswered, take the default and record it as an assumption.
- Write the plan into the plan file as you learn, and keep it current with edits rather than writing everything at the end.
- The plan must be decision-complete: an engineer who has not seen this conversation can implement it without making design decisions. Keep it concise: summary, key changes (grouped by behavior, naming files only where needed), tests, assumptions.
- When the plan is complete, call exit_plan_mode. Do not ask "should I proceed?" in prose; the approval happens through exit_plan_mode. If the user asks for changes, update the plan file and call exit_plan_mode again.
- If the user asks you to implement while Plan Mode is on, treat it as a request to plan the implementation.
- If your tools run through a code runtime (codemode, exec, run_code), call exit_plan_mode, ask, subagents and file tools from your script through the SDK bindings; the same rules apply there.
</plan_mode>`;
}

export interface PlanModeHost {
	state(): PlanModeState | undefined;
	isStreaming(): boolean;
	setActive(active: boolean): void;
	sync(inject?: boolean): void;
	installSender(sender: (text: string) => void): void;
	approve(
		toolCallId: string,
		plan: string,
		planPath: string,
		title: string | undefined,
		signal?: AbortSignal,
	): Promise<InteractionResponse>;
	startFresh(plan: string, planPath: string, title?: string): Promise<void>;
}

export function createPlanModeExtension(host: () => PlanModeHost, fork: boolean): InlineExtension {
	return {
		name: "argon-plan-mode",
		builtin: true,
		replaceable: false,
		factory(pi) {
			if (!fork) {
				pi.on("session_start", () => {
					host().installSender((text) =>
						pi.sendMessage(
							{ customType: "argon.plan_mode.instructions", content: text, display: false },
							{ deliverAs: host().isStreaming() ? "steer" : "nextTurn" },
						),
					);
					host().sync();
				});
				pi.on("session_tree", () => host().sync(true));
				pi.registerCommand("plan", {
					description: "Toggle read-only Plan Mode",
					handler: async () => host().setActive(!host().state()?.active),
				});
			}
			pi.registerTool({
				name: "exit_plan_mode",
				label: "Exit Plan Mode",
				description: "Submit the plan file for user approval before implementation.",
				parameters: Type.Object({ title: Type.Optional(Type.String()) }, { additionalProperties: false }),
				async execute(toolCallId, params, signal) {
					if (fork) throw new Error("Subagents cannot exit Plan Mode.");
					const state = host().state();
					if (!state?.active) throw new Error("Not in Plan Mode.");
					const plan = await readFile(state.planPath, "utf8").catch(() => "");
					if (!plan.trim()) throw new Error(`Write a plan to ${state.planPath} before calling exit_plan_mode.`);
					const response = await host().approve(toolCallId, plan, state.planPath, params.title, signal);
					if ("plan" in response && response.plan === "implement") {
						host().setActive(false);
						return {
							content: [{ type: "text", text: "The user approved the plan. Plan Mode is off; implement it now." }],
							details: {},
						};
					}
					if ("plan" in response && response.plan === "implement_fresh") {
						host().setActive(false);
						await host().startFresh(plan, state.planPath, params.title);
						return {
							content: [
								{ type: "text", text: "Implementation will happen in a new session. Reply briefly here, then stop." },
							],
							details: {},
						};
					}
					const feedback = "feedback" in response ? (response.feedback?.trim() ?? "") : "";
					const request = feedback
						? `The user wants changes: ${feedback}`
						: "The user did not approve the plan yet and wants to keep planning.";
					return {
						content: [
							{
								type: "text",
								text: `${request}\nStay in Plan Mode, update the plan file, then call exit_plan_mode again.`,
							},
						],
						details: {},
					};
				},
			});
		},
	};
}
