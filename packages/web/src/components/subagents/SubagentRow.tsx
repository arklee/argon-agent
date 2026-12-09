import type { SubagentRecord, SubagentStatus } from "@argon/shared";
import { AlertCircle, CheckCircle2, ChevronRight, Clock, Hand, Loader2, PauseCircle, XCircle } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { agentColor, agentColorText } from "@/lib/agent-color";
import { formatDuration, formatTokens } from "@/lib/format";
import { isActiveSubagent, subagentElapsed } from "@/lib/subagents";
import { cn } from "@/lib/utils";

export function SubagentStatusIcon({
	status,
	waitingApproval,
	className,
}: {
	status: SubagentStatus;
	waitingApproval?: boolean;
	className?: string;
}) {
	const base = cn("size-3.5 shrink-0", className);
	if (waitingApproval && status === "running") return <Hand className={cn(base, "text-amber-500")} />;
	switch (status) {
		case "running":
			return <Loader2 className={cn(base, "animate-spin text-primary")} />;
		case "queued":
			return <Clock className={cn(base, "text-muted-foreground")} />;
		case "completed":
			return <CheckCircle2 className={cn(base, "text-emerald-500")} />;
		case "failed":
			return <XCircle className={cn(base, "text-destructive")} />;
		case "stopped":
			return <AlertCircle className={cn(base, "text-amber-500")} />;
		case "interrupted":
			return <PauseCircle className={cn(base, "text-muted-foreground")} />;
	}
}

/** Type badge (colored when the definition sets `color`) and the handle when it differs from the type. */
export function SubagentLabel({ record, className }: { record: SubagentRecord; className?: string }) {
	const bg = agentColor(record.agentColor);
	const label = record.agentDisplayName || record.agent;
	const showHandle = record.handle.toLowerCase() !== record.agent.toLowerCase();
	return (
		<span className={cn("flex min-w-0 shrink-0 items-center gap-1", className)}>
			<span
				className={cn("rounded px-1.5 py-0.5 font-mono text-[11px] font-medium", !bg && "bg-muted")}
				style={bg ? { backgroundColor: bg, color: agentColorText(bg) } : undefined}
				title={record.agentDisplayName ? record.agent : undefined}
			>
				{label}
			</span>
			{showHandle && <span className="truncate font-mono text-[11px] text-muted-foreground">@{record.handle}</span>}
		</span>
	);
}

/** Ticks once a second while `active`, so running durations stay current. */
export function useNow(active: boolean): number {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		if (!active) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [active]);
	return now;
}

/** One-line status text: approval wait, current activity, or the status label. */
export function useSubagentStatusText(): (record: SubagentRecord) => string {
	const { t } = useTranslation();
	return (record) => {
		if (record.waitingApproval && record.status === "running") return t("tools.waitingApproval");
		if (record.status === "running" && record.activity) return record.activity;
		return t(`subagents.status.${record.status}`);
	};
}

/** Tokens · duration · files, as compact muted facts. */
export function SubagentFacts({ record, className }: { record: SubagentRecord; className?: string }) {
	const { t } = useTranslation();
	const now = useNow(isActiveSubagent(record.status));
	const elapsed = subagentElapsed(record, now);
	const files = record.changedFiles?.length ?? 0;
	return (
		<span className={cn("flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground tabular-nums", className)}>
			{record.round > 1 && <span>{t("subagents.round", { round: record.round })}</span>}
			{record.tokens ? <span>{t("context.tokens", { tokens: formatTokens(record.tokens) })}</span> : null}
			{files > 0 && <span>{t("tools.subagent.filesChanged", { count: files })}</span>}
			{elapsed !== undefined && elapsed >= 1000 && <span>{formatDuration(elapsed)}</span>}
		</span>
	);
}

/** Clickable row: status, label, description / activity, facts. */
export function SubagentRow({
	record,
	onOpen,
	trailing,
	className,
	showFacts = true,
}: {
	record: SubagentRecord;
	onOpen?: () => void;
	trailing?: ReactNode;
	className?: string;
	showFacts?: boolean;
}) {
	const { t } = useTranslation();
	const statusText = useSubagentStatusText();
	const active = isActiveSubagent(record.status);
	const secondary = active ? statusText(record) : record.error || undefined;
	const clickable = Boolean(onOpen && record.sessionPath);
	return (
		<div className={cn("group/sub flex min-w-0 items-center gap-2 px-3 py-2 text-xs", className)}>
			<button
				type="button"
				disabled={!clickable}
				onClick={onOpen}
				title={clickable ? t("tools.subagent.openTranscript") : statusText(record)}
				className={cn(
					"flex min-w-0 flex-1 items-center gap-2 text-left",
					clickable ? "cursor-pointer" : "cursor-default",
				)}
			>
				<SubagentStatusIcon status={record.status} waitingApproval={record.waitingApproval} />
				<SubagentLabel record={record} />
				<span className="min-w-0 flex-1 truncate">
					<span className="text-foreground/90">{record.description}</span>
					{secondary && (
						<span
							className={cn("ml-2", record.status === "failed" ? "text-destructive" : "text-muted-foreground")}
							title={secondary}
						>
							{secondary}
						</span>
					)}
				</span>
				{showFacts && <SubagentFacts record={record} />}
				{clickable && (
					<ChevronRight className="size-3.5 shrink-0 text-muted-foreground opacity-60 group-hover/sub:opacity-100" />
				)}
			</button>
			{trailing}
		</div>
	);
}
