import type { SessionState } from "@argon/shared";
import { Minimize2 } from "lucide-react";
import { memo, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { SessionContextCard } from "@/components/inspector/SessionContextCard";
import { StepDetailDrawer } from "@/components/inspector/StepDetailDrawer";
import { TimelineOverview } from "@/components/inspector/TimelineOverview";
import { TrajectoryList } from "@/components/inspector/TrajectoryList";
import { Button } from "@/components/ui/button";
import { formatNumber, formatTokens } from "@/lib/format";
import { buildActiveTrajectory, computeSessionTrajectoryStats } from "@/lib/trajectory";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";
import { useSidePanel } from "@/stores/side-panel";
import { useTreeView } from "@/stores/tree-view";

/**
 * Only re-render the inspector when structural session fields change,
 * avoiding per-delta churn while streaming.
 */
function sameTreeSession(a: SessionState | undefined, b: SessionState | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.sessionId === b.sessionId &&
		a.status === b.status &&
		a.readOnly === b.readOnly &&
		a.compacting === b.compacting &&
		a.items.length === b.items.length &&
		a.contextUsage?.tokens === b.contextUsage?.tokens &&
		a.contextUsage?.contextWindow === b.contextUsage?.contextWindow
	);
}

/** Side-panel tab entry for Session Insights (Context stats + vertical trajectory + step drawer). */
export function SessionInspectorTab(_props: { cwd: string }) {
	const { t } = useTranslation();
	const activeSessionId = useApp((s) => s.activeSessionId);
	const cached = useRef<SessionState | undefined>(undefined);
	const session = useApp((s) => {
		const next = s.activeSessionId ? s.sessionStates[s.activeSessionId] : undefined;
		if (!sameTreeSession(cached.current, next)) cached.current = next;
		return cached.current;
	});
	const treeExpandedSessionId = useSidePanel((s) => s.treeExpandedSessionId);

	const snapshot = useTreeView((s) => (session ? s.snapshots[session.sessionId] : undefined));
	const loading = useTreeView((s) => s.loading);
	const selectedNodeId = useTreeView((s) => s.selectedNodeId);
	const loadTree = useTreeView((s) => s.loadTree);

	useEffect(() => {
		if (!session || treeExpandedSessionId === session.sessionId) return;
		void loadTree(session.sessionId);
	}, [session, treeExpandedSessionId, loadTree]);

	const stats = useMemo(() => computeSessionTrajectoryStats(snapshot), [snapshot]);

	if (!activeSessionId || !session) {
		return (
			<div className="flex flex-1 items-center justify-center p-4 text-center text-sm text-muted-foreground">
				{t("tree.empty")}
			</div>
		);
	}

	if (treeExpandedSessionId === session.sessionId) {
		return <StepDetailDrawer session={session} snapshot={snapshot} mode="sidebar" />;
	}

	const hasSelection = Boolean(selectedNodeId && snapshot?.nodes.some((n) => n.id === selectedNodeId));

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<SessionContextCard session={session} stats={stats} variant={hasSelection ? "compact" : "full"} />
			{/* The detail opens under the list instead of replacing it, so the list keeps its place and context. */}
			<div className={cn("flex min-h-0 flex-col", hasSelection ? "flex-[2]" : "flex-1")}>
				<TrajectoryList session={session} snapshot={snapshot} loading={loading} />
			</div>
			{hasSelection && (
				<div className="flex min-h-0 flex-[3] flex-col border-t">
					<StepDetailDrawer session={session} snapshot={snapshot} mode="drawer" />
				</div>
			)}
		</div>
	);
}

/** Expanded main-pane trajectory developer view (Timeline overview + wide table). */
export const SessionInspectorMainView = memo(
	function SessionInspectorMainView({ session }: { session: SessionState }) {
		const { t } = useTranslation();
		const snapshot = useTreeView((s) => s.snapshots[session.sessionId]);
		const loading = useTreeView((s) => s.loading);
		const loadTree = useTreeView((s) => s.loadTree);
		const setTreeExpanded = useSidePanel((s) => s.setTreeExpanded);

		const sessionId = session.sessionId;
		const itemCount = session.items.length;
		const status = session.status;
		const compacting = session.compacting;
		// biome-ignore lint/correctness/useExhaustiveDependencies: reload when the transcript, status or compaction changes.
		useEffect(() => {
			void loadTree(sessionId);
		}, [sessionId, itemCount, status, compacting, loadTree]);

		useEffect(() => {
			const onKeyDown = (e: KeyboardEvent) => {
				if (e.key !== "Escape") return;
				const target = e.target as HTMLElement | null;
				if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
					return;
				}
				setTreeExpanded(undefined);
			};
			window.addEventListener("keydown", onKeyDown);
			return () => window.removeEventListener("keydown", onKeyDown);
		}, [setTreeExpanded]);

		const activeRows = useMemo(() => buildActiveTrajectory(snapshot), [snapshot]);
		const stats = useMemo(() => computeSessionTrajectoryStats(snapshot), [snapshot]);

		return (
			<div className="flex min-h-0 flex-1 flex-col bg-background">
				<div className="flex items-center justify-between gap-3 border-b px-4 py-2">
					<div className="flex min-w-0 items-center gap-3 truncate whitespace-nowrap text-xs">
						<span className="font-semibold">{t("sidePanel.inspector")}</span>
						<span className="font-mono text-[11px] text-muted-foreground tabular-nums">
							{t("inspector.activityValue", {
								turns: formatNumber(stats.turnCount),
								calls: formatNumber(stats.llmCallCount),
								tools: formatNumber(stats.toolCallCount),
							})}
						</span>
						{session.contextUsage && (
							<span className="font-mono text-[11px] text-muted-foreground tabular-nums">
								· {session.contextUsage.tokens === null ? "—" : formatTokens(session.contextUsage.tokens)} /{" "}
								{formatTokens(session.contextUsage.contextWindow)}
							</span>
						)}
					</div>
					<Button
						variant="outline"
						size="xs"
						className="h-7 gap-1.5 text-xs"
						onClick={() => setTreeExpanded(undefined)}
					>
						<Minimize2 className="size-3.5" />
						<span>{t("tree.restoreToPanel")}</span>
					</Button>
				</div>
				<TimelineOverview sessionId={session.sessionId} rows={activeRows} />
				<TrajectoryList session={session} snapshot={snapshot} loading={loading} wide />
			</div>
		);
	},
	(a, b) => sameTreeSession(a.session, b.session),
);
