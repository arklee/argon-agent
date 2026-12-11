import type { SessionState } from "@argon/shared";
import { ChevronDown, ChevronRight, GitBranch, Layers, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { formatCurrency, formatDuration, formatNumber, formatPercent, formatTokens, relativeTime } from "@/lib/format";
import type { SessionTrajectoryStats } from "@/lib/trajectory";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";
import { useTreeView } from "@/stores/tree-view";

function progressBarTone(percent: number | null): string {
	if (percent === null) return "bg-muted-foreground/40";
	if (percent >= 85) return "bg-red-500 dark:bg-red-400";
	if (percent >= 60) return "bg-amber-500 dark:bg-amber-400";
	return "bg-primary";
}

function progressTextTone(percent: number | null): string {
	if (percent === null) return "text-muted-foreground";
	if (percent >= 85) return "text-red-600 dark:text-red-400";
	if (percent >= 60) return "text-amber-600 dark:text-amber-400";
	return "text-foreground";
}

/**
 * Top context & cumulative session statistics card.
 * Supports collapsing into a single-line bar for narrow or half-height side panels.
 */
export function SessionContextCard({
	session,
	stats,
	alwaysExpanded = false,
}: {
	session: SessionState;
	stats: SessionTrajectoryStats;
	alwaysExpanded?: boolean;
}) {
	const { t } = useTranslation();
	const compact = useApp((s) => s.compact);
	const summaryCollapsed = useTreeView((s) => s.summaryCollapsed);
	const toggleSummaryCollapsed = useTreeView((s) => s.toggleSummaryCollapsed);
	const setViewMode = useTreeView((s) => s.setViewMode);

	const collapsed = alwaysExpanded ? false : summaryCollapsed;
	const contextUsage = session.contextUsage;
	const percent = contextUsage?.percent ?? null;
	const clampedPercent = percent === null ? 0 : Math.max(0, Math.min(100, percent));
	const canCompact =
		!session.readOnly && !session.compacting && session.status !== "running" && session.items.length > 0;

	if (collapsed) {
		return (
			<div className="flex items-center gap-2 border-b bg-muted/15 px-3 py-1.5 text-xs">
				<button
					type="button"
					onClick={toggleSummaryCollapsed}
					className="flex min-w-0 flex-1 items-center gap-2 text-left hover:text-foreground"
					title={t("inspector.expandSummary")}
				>
					<ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
					<span className={cn("shrink-0 font-medium tabular-nums", progressTextTone(percent))}>
						{percent !== null ? formatPercent(percent) : "—"}
					</span>
					<div className="h-1.5 min-w-12 flex-1 overflow-hidden rounded-full bg-muted">
						<div
							className={cn("h-full rounded-full transition-[width]", progressBarTone(percent))}
							style={{ width: `${clampedPercent}%` }}
						/>
					</div>
					{contextUsage && (
						<span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
							{contextUsage.tokens === null ? "—" : formatTokens(contextUsage.tokens)} /{" "}
							{formatTokens(contextUsage.contextWindow)}
						</span>
					)}
				</button>
				{stats.cacheHitPercent !== undefined && (
					<span
						className="shrink-0 rounded bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-emerald-600 dark:text-emerald-400"
						title={t("inspector.cacheHit")}
					>
						{stats.cacheHitPercent}%
					</span>
				)}
				{!session.readOnly && (
					<Button
						variant="ghost"
						size="icon-xs"
						disabled={!canCompact}
						onClick={() => void compact()}
						title={session.status === "running" ? t("context.stopFirst") : t("context.compactNow")}
					>
						{session.compacting ? <Loader2 className="animate-spin" /> : <Layers />}
					</Button>
				)}
			</div>
		);
	}

	const usage = stats.usage;
	return (
		<div className="space-y-2.5 border-b bg-muted/15 px-3 py-2.5 text-xs">
			<div className="flex items-center justify-between gap-2">
				{alwaysExpanded ? (
					<span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
						{t("inspector.contextOverview")}
					</span>
				) : (
					<button
						type="button"
						onClick={toggleSummaryCollapsed}
						className="flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground hover:text-foreground"
						title={t("inspector.collapseSummary")}
					>
						<ChevronDown className="size-3.5" />
						<span>{t("inspector.contextOverview")}</span>
					</button>
				)}
				<div className="flex items-center gap-1.5">
					{stats.branchCount > 1 && !alwaysExpanded && (
						<button
							type="button"
							onClick={() => setViewMode("outline")}
							className="inline-flex items-center gap-1 rounded-md border bg-background/70 px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
							title={t("inspector.viewOutline")}
						>
							<GitBranch className="size-3" />
							<span className="tabular-nums">{stats.branchCount}</span>
						</button>
					)}
					{!session.readOnly && (
						<Button
							variant="outline"
							size="xs"
							disabled={!canCompact}
							onClick={() => void compact()}
							title={session.status === "running" ? t("context.stopFirst") : t("context.compactDescription")}
							className="h-6 gap-1 px-2 text-[11px]"
						>
							{session.compacting ? <Loader2 className="size-3 animate-spin" /> : <Layers className="size-3" />}
							<span>{session.compacting ? t("context.compacting") : t("inspector.compact")}</span>
						</Button>
					)}
				</div>
			</div>

			{contextUsage && (
				<div className="space-y-1.5">
					<div className="flex items-baseline justify-between gap-2 tabular-nums">
						<span className={cn("font-semibold", progressTextTone(percent))}>
							{percent !== null
								? t("inspector.usedPercent", { percent: formatPercent(percent) })
								: t("context.unknownUsage")}
						</span>
						<span className="font-mono text-[11px] text-muted-foreground">
							{contextUsage.tokens === null ? "—" : formatTokens(contextUsage.tokens)} /{" "}
							{formatTokens(contextUsage.contextWindow)}
						</span>
					</div>
					<div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
						<div
							className={cn("h-full rounded-full transition-[width]", progressBarTone(percent))}
							style={{ width: `${clampedPercent}%` }}
						/>
					</div>
					{stats.lastCompactionAt !== undefined && (
						<div className="text-[11px] text-muted-foreground">
							{t("inspector.lastCompacted", { time: relativeTime(stats.lastCompactionAt) })}
						</div>
					)}
				</div>
			)}

			<div className="grid grid-cols-2 gap-1.5">
				<div className="rounded-md border bg-background/60 px-2 py-1.5">
					<div className="text-[10px] text-muted-foreground">{t("inspector.activity")}</div>
					<div className="mt-0.5 truncate font-mono text-[11px] font-medium tabular-nums">
						{t("inspector.activityValue", {
							turns: formatNumber(stats.turnCount),
							calls: formatNumber(stats.llmCallCount),
							tools: formatNumber(stats.toolCallCount),
						})}
					</div>
				</div>

				<div className="rounded-md border bg-background/60 px-2 py-1.5">
					<div className="text-[10px] text-muted-foreground">{t("inspector.tokensInOut")}</div>
					<div className="mt-0.5 truncate font-mono text-[11px] font-medium tabular-nums">
						{usage ? `${formatTokens(usage.input)} / ${formatTokens(usage.output)}` : "—"}
					</div>
				</div>

				<div className="rounded-md border bg-background/60 px-2 py-1.5">
					<div className="text-[10px] text-muted-foreground">{t("inspector.cacheHit")}</div>
					<div className="mt-0.5 truncate font-mono text-[11px] font-medium tabular-nums">
						{stats.cacheHitPercent !== undefined && usage ? (
							<>
								<span className="text-emerald-600 dark:text-emerald-400">{stats.cacheHitPercent}%</span>
								<span className="ml-1 text-muted-foreground">({formatTokens(usage.cacheRead)})</span>
							</>
						) : (
							"—"
						)}
					</div>
				</div>

				<div className="rounded-md border bg-background/60 px-2 py-1.5">
					<div className="text-[10px] text-muted-foreground">{t("inspector.costAndTime")}</div>
					<div className="mt-0.5 truncate font-mono text-[11px] font-medium tabular-nums">
						{usage && usage.costTotal > 0 ? formatCurrency(usage.costTotal) : "—"}
						{stats.totalDurationMs > 0 && (
							<span className="ml-1 text-muted-foreground">· {formatDuration(stats.totalDurationMs)}</span>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}
