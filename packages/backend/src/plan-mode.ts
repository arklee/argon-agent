import { randomUUID } from "node:crypto";
import type { ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export interface ProposedPlan {
	title: string;
	content: string;
	createdAt: number;
}

export interface PlanModeState {
	active: boolean;
	proposedPlan?: ProposedPlan;
}

export interface PlanModeHost {
	promptCurrent(text: string): Promise<void>;
	startFreshWithPlan(plan: ProposedPlan, note?: string): Promise<{ sessionId: string }>;
}

export const PLAN_MODE_ENTRY = "argon.plan_mode";
const NAMESPACE = "builtin:plan-mode";

const MUTATING_TOOLS = new Set(["edit", "write", "apply_patch", "update_plan"]);

const SIMPLE_READONLY_COMMANDS = new Set([
	"ls",
	"cat",
	"head",
	"tail",
	"wc",
	"pwd",
	"rg",
	"fd",
	"which",
	"tree",
	"stat",
	"file",
	"basename",
	"dirname",
	"realpath",
	"echo",
	"grep",
	"egrep",
	"fgrep",
	"sort",
	"uniq",
	"cut",
	"nl",
	"tr",
	"diff",
]);

const SAFE_GIT_SUBCOMMANDS = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files", "grep", "describe"]);

function hasUnquotedRedirectOrSubst(command: string): boolean {
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const prev = i > 0 ? command[i - 1] : "";
		if (quote === "'") {
			if (ch === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (ch === '"' && prev !== "\\") quote = null;
			else if (ch === "`" || (ch === "$" && command[i + 1] === "(")) return true;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "`" || ch === ">" || (ch === "$" && command[i + 1] === "(")) return true;
	}
	return false;
}

function splitShellSegments(command: string): string[] | null {
	const segments: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const prev = i > 0 ? command[i - 1] : "";
		if (quote === "'") {
			current += ch;
			if (ch === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			current += ch;
			if (ch === '"' && prev !== "\\") quote = null;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === ";" || ch === "\n") {
			if (current.trim()) segments.push(current.trim());
			current = "";
			continue;
		}
		if ((ch === "&" && command[i + 1] === "&") || (ch === "|" && command[i + 1] === "|")) {
			if (current.trim()) segments.push(current.trim());
			current = "";
			i++;
			continue;
		}
		if (ch === "|") {
			if (current.trim()) segments.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	if (quote !== null) return null;
	if (current.trim()) segments.push(current.trim());
	return segments;
}

function isSegmentReadOnly(segment: string): boolean {
	const tokens = segment.trim().split(/\s+/);
	const cmd = tokens[0];
	if (!cmd) return false;

	if (SIMPLE_READONLY_COMMANDS.has(cmd)) return true;

	if (cmd === "find") {
		return !tokens.some((t) =>
			["-exec", "-execdir", "-delete", "-ok", "-okdir", "-fprint", "-fprintf", "-fls"].includes(t),
		);
	}

	if (cmd === "sed") {
		return !tokens.some((t) => t === "-i" || t.startsWith("-i") || t === "--in-place");
	}

	if (cmd === "git") {
		const sub = tokens.find((t, idx) => idx > 0 && !t.startsWith("-"));
		if (!sub) return false;
		if (SAFE_GIT_SUBCOMMANDS.has(sub)) return true;
		if (sub === "branch") {
			return !tokens.some((t) => ["-d", "-D", "-m", "-M", "-c", "-C", "--delete", "--move", "--copy"].includes(t));
		}
		if (sub === "tag") {
			return !tokens.some((t) => ["-d", "-a", "-s", "-f", "--delete", "--annotate", "--sign", "--force"].includes(t));
		}
		return false;
	}

	return false;
}

export function isReadOnlyPlanCommand(command: string): boolean {
	const trimmed = command.trim();
	if (!trimmed) return false;
	if (hasUnquotedRedirectOrSubst(trimmed)) return false;
	const segments = splitShellSegments(trimmed);
	if (!segments || segments.length === 0) return false;
	return segments.every(isSegmentReadOnly);
}

function readPlanModeFromSession(ctx: Pick<ExtensionContext, "sessionManager">): boolean {
	const entries = ctx.sessionManager.getBranch?.() ?? ctx.sessionManager.getEntries();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type !== "custom" || entry.customType !== PLAN_MODE_ENTRY) continue;
		const data = entry.data as { active?: unknown } | null | undefined;
		if (typeof data?.active === "boolean") return data.active;
	}
	return false;
}

export function buildImplementationPrompt(plan: ProposedPlan, note?: string): string {
	const parts = [
		`Implement the following approved plan: "${plan.title}"`,
		"",
		plan.content,
		"",
		"Proceed with implementation. Keep changes focused and verify them with the relevant checks.",
	];
	if (note?.trim()) {
		parts.push("", `Additional user instructions: ${note.trim()}`);
	}
	return parts.join("\n");
}

export function createPlanModeExtension(host: () => PlanModeHost): InlineExtension {
	return {
		name: "plan-mode",
		builtin: true,
		replaceable: true,
		factory(pi) {
			let state: PlanModeState = { active: false };

			const publish = (next: PlanModeState) => {
				state = next;
				pi.events.emit("argon:ui:state", {
					namespace: NAMESPACE,
					state: next.active || next.proposedPlan ? next : undefined,
				});
			};

			const setActive = (active: boolean) => {
				pi.appendEntry(PLAN_MODE_ENTRY, { active });
				publish({ active, ...(active && state.proposedPlan ? { proposedPlan: state.proposedPlan } : {}) });
			};

			const syncFromSession = (ctx: ExtensionContext) => {
				publish({ active: readPlanModeFromSession(ctx) });
			};

			pi.on("session_start", (_event, ctx) => syncFromSession(ctx));
			pi.on("session_tree", (_event, ctx) => syncFromSession(ctx));

			pi.events.on("argon:ui:hello", () => {
				pi.events.emit("argon:ui:state", {
					namespace: NAMESPACE,
					state: state.active || state.proposedPlan ? state : undefined,
				});
			});

			pi.registerCommand("plan", {
				description: "Toggle read-only Plan Mode",
				handler: async (_args, ctx) => {
					const next = !state.active;
					setActive(next);
					ctx.ui.notify(next ? "Plan Mode enabled (read-only)" : "Plan Mode disabled", "info");
				},
			});

			pi.events.emit("argon:ui:serve", {
				namespace: NAMESPACE,
				async handle(method: string, params: unknown) {
					if (method === "setActive") {
						const active = Boolean((params as { active?: unknown } | undefined)?.active);
						setActive(active);
						return { active };
					}
					if (method === "dismissPlan") {
						publish({ active: state.active });
						return { ok: true };
					}
					if (method === "approve") {
						const p = (params ?? {}) as { mode?: unknown; note?: unknown };
						const mode = p.mode === "clear" ? "clear" : "current";
						const note = typeof p.note === "string" ? p.note : undefined;
						const plan = state.proposedPlan;
						if (!plan) throw new Error("No proposed plan to approve");
						setActive(false);
						const promptText = buildImplementationPrompt(plan, note);
						if (mode === "clear") {
							return await host().startFreshWithPlan(plan, note);
						}
						await host().promptCurrent(promptText);
						return { ok: true };
					}
					throw new Error(`Unknown method: ${method}`);
				},
			});

			pi.on("before_agent_start", (event) => {
				if (!state.active) return;
				const instructions = [
					"## Plan Mode (Read-Only)",
					"You are currently in **Plan Mode**. Do NOT modify files, run mutating shell commands, or call `update_plan`.",
					"1. Explore the codebase using read-only tools (`read`, `grep`, `find`, `ls`, or read-only inspection commands).",
					"2. Use `ask` to clarify ambiguous requirements or architectural tradeoffs with the user before finalizing.",
					"3. Once your plan is decision-complete, call `propose_plan` with a clear title and detailed Markdown implementation plan, then wait for the user's approval.",
				].join("\n");
				return {
					systemPrompt: `${event.systemPrompt}\n\n${instructions}`,
				};
			});

			pi.on("tool_call", (event) => {
				if (!state.active) return;
				if (MUTATING_TOOLS.has(event.toolName)) {
					return {
						block: true,
						reason: `Blocked by Plan Mode: "${event.toolName}" is disabled in read-only Plan Mode. Use read-only tools and propose_plan instead.`,
					};
				}
				if (event.toolName === "bash" || event.toolName === "exec_command") {
					const input = event.input as { command?: unknown; cmd?: unknown } | undefined;
					const command =
						typeof input?.cmd === "string" ? input.cmd : typeof input?.command === "string" ? input.command : "";
					if (!isReadOnlyPlanCommand(command)) {
						return {
							block: true,
							reason:
								"Blocked by Plan Mode: only strictly read-only inspection commands are allowed while in Plan Mode.",
						};
					}
				}
				if (event.toolName === "write_stdin") {
					const chars = (event.input as { chars?: unknown } | undefined)?.chars;
					if (typeof chars === "string" && chars.length > 0 && chars !== "\x03") {
						return {
							block: true,
							reason: "Blocked by Plan Mode: sending interactive input is disabled while in Plan Mode.",
						};
					}
				}
			});

			pi.registerTool({
				name: "propose_plan",
				label: "Propose Plan",
				description:
					"Submit a complete, decision-ready implementation plan for the user to review and approve before making any edits.",
				promptSnippet: "Submit a structured implementation plan for user approval in Plan Mode",
				parameters: Type.Object(
					{
						title: Type.String({ minLength: 1, maxLength: 200 }),
						plan: Type.String({ minLength: 1, maxLength: 50_000 }),
					},
					{ additionalProperties: false },
				),
				async execute(_toolCallId, params) {
					const proposedPlan: ProposedPlan = {
						title: params.title.trim(),
						content: params.plan.trim(),
						createdAt: Date.now(),
					};
					if (!proposedPlan.title || !proposedPlan.content) {
						throw new Error("Plan title and content must not be blank.");
					}
					publish({ active: state.active, proposedPlan });
					return {
						content: [
							{
								type: "text",
								text: `Plan "${proposedPlan.title}" has been presented to the user. Wait for the user to approve or request changes before making any edits.`,
							},
						],
						details: { id: randomUUID(), ...proposedPlan },
					};
				},
			});
		},
	};
}
