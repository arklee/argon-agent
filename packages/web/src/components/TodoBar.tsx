import { Check, CheckCircle2, ChevronDown, ChevronRight, Circle, Loader2, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { callExtension, useExtensionState } from "@/slots/extension";
import { useApp } from "@/stores/app";

interface TodoItem {
	step: string;
	status: "pending" | "in_progress" | "completed";
}

interface TodoState {
	items: TodoItem[];
	explanation?: string;
	updatedAt: number;
}

export function TodoBar() {
	const { t } = useTranslation();
	const state = useExtensionState<TodoState>("builtin:todo");
	const running = useApp(
		(s) => (s.activeSessionId ? s.sessionStates[s.activeSessionId]?.status : undefined) === "running",
	);
	const [expanded, setExpanded] = useState(false);

	if (!state || !Array.isArray(state.items) || state.items.length === 0) return null;

	const items = state.items;
	const doneCount = items.filter((item) => item.status === "completed").length;
	const activeItem = items.find((item) => item.status === "in_progress");
	const allDone = doneCount === items.length;

	const dismiss = (event: React.MouseEvent) => {
		event.stopPropagation();
		void callExtension("builtin:todo", "clear", {}).catch(() => {});
	};

	return (
		<div className="mb-2 overflow-hidden rounded-xl border bg-muted/40 text-xs">
			<div className="flex items-center gap-2 px-3 py-1.5">
				<button
					type="button"
					onClick={() => setExpanded((v) => !v)}
					aria-expanded={expanded}
					aria-label={expanded ? t("todo.collapse") : t("todo.expand")}
					className="flex min-w-0 flex-1 items-center gap-2 text-left"
				>
					{expanded ? (
						<ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
					) : (
						<ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
					)}
					{allDone ? (
						<CheckCircle2 className="size-3.5 shrink-0 text-emerald-500" />
					) : activeItem ? (
						<Loader2 className={cn("size-3.5 shrink-0 text-primary", running && "animate-spin")} />
					) : (
						<Circle className="size-3.5 shrink-0 text-muted-foreground" />
					)}
					<span className="shrink-0 font-medium tabular-nums text-foreground">
						{t("todo.progress", { done: String(doneCount), total: String(items.length) })}
					</span>
					<span className="min-w-0 flex-1 truncate text-muted-foreground">
						{allDone
							? t("todo.completed")
							: (activeItem?.step ?? items.find((i) => i.status === "pending")?.step ?? "")}
					</span>
				</button>
				{allDone && (
					<button
						type="button"
						onClick={dismiss}
						title={t("todo.clear")}
						aria-label={t("todo.clear")}
						className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
					>
						<X className="size-3.5" />
					</button>
				)}
			</div>
			{expanded && (
				<div className="space-y-1 border-t bg-background/50 px-3 py-2">
					{state.explanation && <p className="mb-1.5 text-[11px] text-muted-foreground">{state.explanation}</p>}
					{items.map((item, idx) => (
						<div
							// biome-ignore lint/suspicious/noArrayIndexKey: todo items are positional within a snapshot
							key={idx}
							className={cn(
								"flex items-start gap-2 leading-snug",
								item.status === "completed" && "text-muted-foreground line-through",
								item.status === "in_progress" && "font-medium text-foreground",
								item.status === "pending" && "text-muted-foreground",
							)}
						>
							<span className="mt-0.5 shrink-0">
								{item.status === "completed" ? (
									<Check className="size-3 text-emerald-500" />
								) : item.status === "in_progress" ? (
									<Loader2 className={cn("size-3 text-primary", running && "animate-spin")} />
								) : (
									<Circle className="size-3 text-muted-foreground/60" />
								)}
							</span>
							<span className="min-w-0 flex-1 break-words">{item.step}</span>
						</div>
					))}
				</div>
			)}
		</div>
	);
}
