import type { SessionState } from "@argon/shared";
import { Inbox, Square } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	backgroundSubagents,
	deliverHeldSubagents,
	isActiveSubagent,
	openSubagent,
	sortActiveSubagents,
	stopSubagents,
	useAsyncSubagents,
} from "@/lib/subagents";
import { SubagentRow } from "./SubagentRow";

const COLLAPSED_ROWS = 3;

/**
 * Above the composer: the session's active subagents (open, stop, background) and results held for the next
 * turn after the user stopped the parent (hand them to the agent now).
 */
export function SubagentDock({ session }: { session: SessionState }) {
	const { t } = useTranslation();
	const enabled = useAsyncSubagents();
	const [expanded, setExpanded] = useState(false);
	const active = useMemo(
		() => sortActiveSubagents((session.subagents ?? []).filter((r) => isActiveSubagent(r.status))),
		[session.subagents],
	);
	const held = useMemo(
		() => (session.subagents ?? []).filter((r) => r.delivery === "held").length,
		[session.subagents],
	);
	if (!enabled || (active.length === 0 && held === 0)) return null;
	const shown = expanded ? active : active.slice(0, COLLAPSED_ROWS);
	const hidden = active.length - shown.length;
	const running = active.filter((r) => r.status === "running").length;
	const waiting = active.filter((r) => r.status === "running" && r.waitingApproval).length;
	return (
		<div className="mx-auto w-full max-w-3xl px-6 pb-2">
			<div className="overflow-hidden rounded-xl border bg-muted/30 text-xs">
				{active.length > 0 && (
					<>
						<div className="flex items-center gap-2 px-3 pt-2 pb-1 text-muted-foreground">
							<span className="flex flex-1 items-center gap-2 font-medium">
								<span>{t("subagents.dock.summary", { running, queued: active.length - running })}</span>
								{waiting > 0 && (
									<span className="rounded bg-amber-500/15 px-1.5 py-px text-[11px] text-amber-600 dark:text-amber-400">
										{t("subagents.dock.waitingApproval", { count: waiting })}
									</span>
								)}
							</span>
							<Button
								type="button"
								variant="ghost"
								size="xs"
								className="text-muted-foreground hover:text-destructive"
								onClick={() => void stopSubagents(session.sessionId)}
							>
								<Square className="mr-1 size-2.5 fill-current" />
								{t("subagents.dock.stopAll")}
							</Button>
						</div>
						<div className="max-h-48 overflow-y-auto">
							{shown.map((record) => (
								<SubagentRow
									key={record.id}
									record={record}
									onOpen={() => void openSubagent(record)}
									onStop={() => void stopSubagents(session.sessionId, record.id)}
									onBackground={() => void backgroundSubagents(session.sessionId, record.id)}
									className="py-1.5 hover:bg-muted/60"
								/>
							))}
						</div>
						{hidden > 0 && (
							<button
								type="button"
								className="w-full px-3 py-1.5 text-left text-muted-foreground hover:text-foreground"
								onClick={() => setExpanded(true)}
							>
								{t("subagents.dock.more", { count: hidden })}
							</button>
						)}
					</>
				)}
				{held > 0 && (
					<div className="flex items-center gap-2 border-t px-3 py-1.5 text-muted-foreground first:border-t-0">
						<Inbox className="size-3.5 shrink-0" />
						<span className="min-w-0 flex-1 truncate">{t("subagents.dock.held", { count: held })}</span>
						<Button
							type="button"
							variant="outline"
							size="xs"
							disabled={session.status !== "idle"}
							onClick={() => void deliverHeldSubagents(session.sessionId)}
						>
							{t("subagents.dock.deliver")}
						</Button>
					</div>
				)}
			</div>
		</div>
	);
}
