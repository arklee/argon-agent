import type { SessionState } from "@argon/shared";
import { ChevronsDownUp, ChevronsUpDown, Maximize2, SlidersHorizontal } from "lucide-react";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { formatCurrency, formatDuration, formatNumber, formatTokens } from "@/lib/format";
import { inputTokens } from "@/lib/trajectory";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";
import { useSidePanel } from "@/stores/side-panel";
import { useTrajectory } from "@/stores/trajectory";
import { TrajectoryInspector } from "./TrajectoryInspector";
import { TrajectoryList } from "./TrajectoryList";

/** 「Chat | Trajectory」 in the chat header (decisions D54). */
export function TrajectoryViewSwitch({ session }: { session: SessionState }) {
	const { t } = useTranslation();
	const expanded = useSidePanel((s) => s.treeExpandedSessionId === session.sessionId);
	const setExpanded = useSidePanel((s) => s.setTreeExpanded);
	const option = (on: boolean, label: string, onClick: () => void) => (
		<button
			type="button"
			role="tab"
			aria-selected={on}
			onClick={onClick}
			className={cn(
				"inline-flex h-6 items-center rounded-md px-2.5 text-xs transition-colors",
				on ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
			)}
		>
			{label}
		</button>
	);
	return (
		<div
			role="tablist"
			aria-label={t("trajectory.viewSwitch")}
			className="inline-flex shrink-0 rounded-lg bg-muted p-0.5"
		>
			{option(!expanded, t("trajectory.chat"), () => setExpanded(undefined))}
			{option(expanded, t("trajectory.title"), () => setExpanded(session.sessionId))}
		</div>
	);
}

function Summary({ session, compact }: { session: SessionState; compact: boolean }) {
	const { t } = useTranslation();
	const totals = useTrajectory((s) => s.snapshots[session.sessionId]?.totals);
	if (!totals) return <span />;
	const input = inputTokens(totals.usage);
	const parts = [
		t("trajectory.summary.turns", { count: totals.turns }),
		compact ? undefined : t("trajectory.summary.requests", { count: totals.requests }),
		compact ? undefined : t("trajectory.summary.tools", { count: totals.toolCalls }),
		totals.activeMs ? formatDuration(totals.activeMs) : undefined,
		input !== undefined ? `↑${formatTokens(input)}` : undefined,
		!compact && totals.usage?.output ? `↓${formatTokens(totals.usage.output)}` : undefined,
		!compact && totals.usage?.costTotal ? formatCurrency(totals.usage.costTotal) : undefined,
	].filter(Boolean);
	const full = [
		t("trajectory.summary.turns", { count: totals.turns }),
		t("trajectory.summary.requests", { count: totals.requests }),
		t("trajectory.summary.tools", { count: totals.toolCalls }),
		totals.usage ? `↓${formatTokens(totals.usage.output)}` : undefined,
		totals.usage?.costTotal ? formatCurrency(totals.usage.costTotal) : undefined,
	]
		.filter(Boolean)
		.join(" · ");
	return (
		<span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground" title={full}>
			<span className="truncate tabular-nums">{parts.join(" · ")}</span>
			{totals.errors > 0 && (
				<span className="shrink-0 text-destructive">
					· {t("trajectory.summary.errors", { count: totals.errors, value: formatNumber(totals.errors) })}
				</span>
			)}
		</span>
	);
}

function DisplayMenu({ session }: { session: SessionState }) {
	const { t } = useTranslation();
	const display = useTrajectory((s) => s.display);
	const setDisplay = useTrajectory((s) => s.setDisplay);
	const setAllTurns = useTrajectory((s) => s.setAllTurns);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label={t("trajectory.display.label")}
					title={t("trajectory.display.label")}
				>
					<SlidersHorizontal />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				<DropdownMenuLabel>{t("trajectory.display.label")}</DropdownMenuLabel>
				<DropdownMenuCheckboxItem
					checked={display.thinking}
					onCheckedChange={(v) => setDisplay({ thinking: v === true })}
					onSelect={(e) => e.preventDefault()}
				>
					{t("trajectory.display.thinking")}
				</DropdownMenuCheckboxItem>
				<DropdownMenuCheckboxItem
					checked={display.results}
					onCheckedChange={(v) => setDisplay({ results: v === true })}
					onSelect={(e) => e.preventDefault()}
				>
					{t("trajectory.display.results")}
				</DropdownMenuCheckboxItem>
				<DropdownMenuCheckboxItem
					checked={display.system}
					onCheckedChange={(v) => setDisplay({ system: v === true })}
					onSelect={(e) => e.preventDefault()}
				>
					{t("trajectory.display.system")}
				</DropdownMenuCheckboxItem>
				<DropdownMenuSeparator />
				<DropdownMenuItem onSelect={() => setAllTurns(session.sessionId, true)}>
					<ChevronsUpDown />
					{t("trajectory.display.expandAll")}
				</DropdownMenuItem>
				<DropdownMenuItem onSelect={() => setAllTurns(session.sessionId, false)}>
					<ChevronsDownUp />
					{t("trajectory.display.collapseAll")}
				</DropdownMenuItem>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function BranchCount({ session }: { session: SessionState }) {
	const { t } = useTranslation();
	const count = useTrajectory((s) => s.snapshots[session.sessionId]?.branchCount ?? 0);
	if (count < 2) return null;
	return (
		<span className="shrink-0 text-xs text-muted-foreground" title={t("trajectory.branchCountHint")}>
			{t("trajectory.branchCount", { count })}
		</span>
	);
}

/** The trajectory filling the main area; the side panel's tab is its inspector. */
export function TrajectoryMainView({ session }: { session: SessionState }) {
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex h-9 shrink-0 items-center gap-3 border-b px-4">
				<Summary session={session} compact={false} />
				<span className="ml-auto flex items-center gap-2">
					<BranchCount session={session} />
					<DisplayMenu session={session} />
				</span>
			</div>
			<div className="mx-auto flex min-h-0 w-full max-w-5xl flex-1 flex-col">
				<TrajectoryList session={session} layout="full" />
			</div>
		</div>
	);
}

/** Side panel tab: the compact list next to the chat, or the inspector while the main area shows the trajectory. */
export function TrajectoryTab(_props: { cwd: string }) {
	const { t } = useTranslation();
	const cached = useRef<SessionState | undefined>(undefined);
	const session = useApp((s) => {
		const next = s.activeSessionId ? s.sessionStates[s.activeSessionId] : undefined;
		if (!sameTrajectorySession(cached.current, next)) cached.current = next;
		return cached.current;
	});
	const expanded = useSidePanel((s) => Boolean(session) && s.treeExpandedSessionId === session?.sessionId);
	const compactDetail = useTrajectory((s) => s.compactDetail && s.selection?.sessionId === session?.sessionId);
	const setExpanded = useSidePanel((s) => s.setTreeExpanded);

	if (!session) {
		return (
			<div className="flex flex-1 items-center justify-center p-4 text-center text-sm text-muted-foreground">
				{t("trajectory.noSession")}
			</div>
		);
	}
	if (expanded) return <TrajectoryInspector session={session} layout="full" />;
	if (compactDetail) return <TrajectoryInspector session={session} layout="compact" />;
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex h-9 shrink-0 items-center gap-1 border-b pr-1.5 pl-2.5">
				<Summary session={session} compact />
				<span className="ml-auto flex shrink-0 items-center gap-0.5">
					<BranchCount session={session} />
					<DisplayMenu session={session} />
					<Button
						variant="ghost"
						size="icon-xs"
						aria-label={t("trajectory.openInMain")}
						title={t("trajectory.openInMain")}
						onClick={() => setExpanded(session.sessionId)}
					>
						<Maximize2 />
					</Button>
				</span>
			</div>
			<TrajectoryList session={session} layout="compact" />
		</div>
	);
}

/** Re-render only for what the trajectory reads from the session (not every streamed token). */
function sameTrajectorySession(a: SessionState | undefined, b: SessionState | undefined): boolean {
	if (!a || !b) return a === b;
	return (
		a.sessionId === b.sessionId &&
		a.status === b.status &&
		a.items.length === b.items.length &&
		a.readOnly === b.readOnly &&
		a.subagents === b.subagents &&
		a.contextUsage?.contextWindow === b.contextUsage?.contextWindow
	);
}
