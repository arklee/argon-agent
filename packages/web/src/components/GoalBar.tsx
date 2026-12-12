import type { GoalState } from "@argon/shared";
import { Check, CheckCircle2, ChevronDown, Pause, Pencil, Play, Target, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { useExtensionState } from "@/slots/extension";
import { useApp } from "@/stores/app";

export function GoalBar() {
	const { t } = useTranslation();
	const goal = useExtensionState<GoalState>("builtin:goal");
	const send = useApp((s) => s.sendPrompt);
	const busy = useApp((s) => (s.activeSessionId ? s.sessionStates[s.activeSessionId]?.status !== "idle" : true));
	const [expanded, setExpanded] = useState(false);
	if (!goal || typeof goal.objective !== "string") return null;
	const active = goal.status === "active";
	const done = goal.status === "complete";
	const overBudget = goal.budget !== undefined && goal.tokens >= goal.budget;
	const action = (command: "resume" | "pause" | "edit" | "clear" | "complete", Icon: typeof Play) => (
		<button
			type="button"
			title={t(`goal.actions.${command}`)}
			aria-label={t(`goal.actions.${command}`)}
			className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
			disabled={busy && !active}
			onClick={() => void send(`/goal ${command}`).catch(() => {})}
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
