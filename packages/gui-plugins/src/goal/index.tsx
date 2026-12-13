import type { GuiHost, SessionScope } from "@argon/gui-sdk";
import { cn } from "cn";
import { Check, CheckCircle2, ChevronDown, Pause, Pencil, Play, Target, X } from "lucide-react";
import { useState } from "react";
import { reportError } from "../common/report-error.ts";

export default function activate(host: GuiHost) {
	return host.gui.add("composer.status", {
		id: "goal",
		order: 5,
		component: ({ scope }) => <GoalBar host={host} scope={scope} />,
	});
}

const statuses = ["active", "paused", "blocked", "complete", "budget_limited", "turn_limited"] as const;
interface Goal {
	actionRevision?: string;
	objective: string;
	status: (typeof statuses)[number];
	turns: number;
	tokens: number;
	budget?: number;
}
function isGoal(value: unknown): value is Goal {
	if (!value || typeof value !== "object") return false;
	const goal = value as Partial<Goal>;
	return (
		typeof goal.objective === "string" &&
		statuses.some((status) => status === goal.status) &&
		Number.isFinite(goal.turns) &&
		Number.isFinite(goal.tokens) &&
		(goal.budget === undefined || Number.isFinite(goal.budget))
	);
}

type GoalAction = "resume" | "pause" | "edit" | "clear" | "complete";

function GoalBar({ host, scope }: { host: GuiHost; scope: SessionScope }) {
	const t = host.gui.useT();
	const goal = scope.extension!.useState();
	const busy = scope.useOwnerStatus() !== "idle";
	const [expanded, setExpanded] = useState(false);
	if (!isGoal(goal)) return null;
	const active = goal.status === "active";
	const done = goal.status === "complete";
	const overBudget = goal.budget !== undefined && goal.tokens >= goal.budget;
	const { actionRevision } = goal;
	const runAction = async (command: GoalAction, expectedRevision: string) => {
		try {
			if (command === "edit") {
				const next = await host.gui.dialogs?.prompt(scope, {
					title: t("goal.actions.edit"),
					defaultValue: goal.objective,
					multiline: true,
				});
				if (next === undefined) return;
				const trimmed = next.trim();
				if (!trimmed || trimmed === goal.objective) return;
				await scope.extension!.call("edit", { objective: trimmed, expectedRevision });
				return;
			}
			await scope.extension!.call(command, {});
		} catch (error) {
			reportError(host, t, scope, error);
		}
	};
	// Older backends publish goal state but have no RPC handler. Keep the status and details readable.
	const action = (command: GoalAction, Icon: typeof Play) =>
		typeof actionRevision === "string" && (
			<button
				type="button"
				title={t(`goal.actions.${command}`)}
				aria-label={t(`goal.actions.${command}`)}
				className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
				disabled={scope.owner.readOnly || (busy && !active)}
				onClick={() => void runAction(command, actionRevision)}
			>
				<Icon className="size-3.5" />
			</button>
		);
	return (
		<div className="mb-2 rounded-xl border bg-muted/40 text-xs">
			<div className="flex items-center gap-1 px-2 py-1">
				<button
					type="button"
					className="flex min-w-0 flex-1 items-center gap-2 p-1 text-left"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
				>
					{done ? (
						<CheckCircle2 className="size-4 shrink-0 text-emerald-500" />
					) : (
						<Target className={cn("size-4 shrink-0", active ? "text-primary" : "text-muted-foreground")} />
					)}
					<span className="shrink-0 font-medium">{t(`goal.status.${goal.status}`)}</span>
					<span className="flex-1 truncate text-muted-foreground">{goal.objective}</span>
					<ChevronDown className={cn("size-3.5 shrink-0 text-muted-foreground", expanded && "rotate-180")} />
				</button>
				{active ? action("pause", Pause) : done ? action("clear", X) : !overBudget && action("resume", Play)}
				{!active && !done && action("edit", Pencil)}
			</div>
			{expanded && (
				<div className="border-t px-3 py-2">
					<p className="max-h-32 overflow-auto whitespace-pre-wrap break-words">{goal.objective}</p>
					<div className="mt-1 flex items-center gap-1 text-muted-foreground">
						<span className="flex-1 tabular-nums">
							{t("goal.usage", {
								turns: String(goal.turns),
								tokens: goal.tokens.toLocaleString() + (goal.budget ? ` / ${goal.budget.toLocaleString()}` : ""),
							})}
						</span>
						{!done && action("complete", Check)}
						{!done && action("clear", X)}
					</div>
					{overBudget && !done && <p className="mt-1 text-muted-foreground">{t("goal.increase")}</p>}
				</div>
			)}
		</div>
	);
}
