import type { SessionState, SessionTreeNode, SessionTreeSnapshot } from "@argon/shared";
import {
	ChevronDown,
	ChevronRight,
	ChevronsDownUp,
	ChevronsUpDown,
	CircleAlert,
	CircleCheck,
	CircleDashed,
	CircleX,
	Code2,
	GitBranch,
	GitCommitHorizontal,
	Link2,
	ListTree,
	Maximize2,
	Rows3,
	Search,
	Tag,
	Wrench,
	X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BranchPill } from "@/components/inspector/BranchPill";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { t as i18nT } from "@/i18n";
import { formatDuration, formatTokens } from "@/lib/format";
import {
	type ActiveTrajectoryRow,
	buildActiveTrajectory,
	buildOutlineRows,
	filterTrajectoryNodes,
	type OutlineRow,
} from "@/lib/trajectory";
import { cacheHitPercent } from "@/lib/tree-stats";
import { buildTurnTimeline, summarizeToolArgs } from "@/lib/tree-steps";
import { cn } from "@/lib/utils";
import { useSidePanel } from "@/stores/side-panel";
import { useTreeView } from "@/stores/tree-view";

const CODE_CONTAINER_TOOLS = new Set(["codemode", "exec", "run_code"]);

function isLowCacheHit(usage: SessionTreeNode["totalUsage"], hitRate: number | undefined): boolean {
	if (!usage || hitRate === undefined) return false;
	const totalInput = usage.input + usage.cacheRead + usage.cacheWrite;
	return totalInput >= 4000 && hitRate < 20;
}

function nodeDisplayTitle(node: SessionTreeNode, translate: typeof i18nT): string {
	if (node.kind === "compaction") return translate("tree.milestone.compaction");
	if (node.kind === "branch_summary") return translate("tree.milestone.branchSummary");
	return node.userPreview ?? node.assistantPreview ?? translate("tree.emptyTurn");
}

function TurnCallsInline({
	node,
	selectedStepId,
	selectedToolCallId,
	onSelectStep,
	onSelectToolCall,
}: {
	node: SessionTreeNode;
	selectedStepId?: string;
	selectedToolCallId?: string;
	onSelectStep: (stepId: string) => void;
	onSelectToolCall: (stepId: string, callId: string) => void;
}) {
	const { t } = useTranslation();
	const timeline = useMemo(() => buildTurnTimeline(node.steps), [node.steps]);
	let llmIndex = 0;

	return (
		<div className="mt-1.5 space-y-1 border-l border-border/70 pl-2.5">
			{timeline.map((item) => {
				if (item.type === "llm") {
					llmIndex += 1;
					const hitRate = item.step.usage ? cacheHitPercent(item.step.usage) : undefined;
					const isStepSelected = selectedStepId === item.step.entryId && !selectedToolCallId;
					return (
						<div key={item.step.entryId} className="space-y-0.5">
							<button
								type="button"
								onClick={(e) => {
									e.stopPropagation();
									onSelectStep(item.step.entryId);
								}}
								className={cn(
									"flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[11px] transition-colors",
									isStepSelected ? "bg-primary/15 text-foreground" : "hover:bg-muted/70",
								)}
							>
								<GitCommitHorizontal className="size-3 shrink-0 text-primary" />
								<span className="shrink-0 font-mono font-medium">REQ #{llmIndex}</span>
								<span className="min-w-0 flex-1 truncate text-muted-foreground">
									{item.step.preview || item.step.model || ""}
								</span>
								{hitRate !== undefined && (
									<span
										className={cn(
											"shrink-0 font-mono text-[10px] tabular-nums",
											isLowCacheHit(item.step.usage, hitRate)
												? "text-amber-600 dark:text-amber-400"
												: "text-emerald-600 dark:text-emerald-400",
										)}
										title={
											isLowCacheHit(item.step.usage, hitRate) ? t("inspector.lowCacheHitHint") : t("inspector.cacheHit")
										}
									>
										{hitRate}%
									</span>
								)}
								{item.step.durationMs !== undefined && item.step.durationMs > 0 && (
									<span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
										{formatDuration(item.step.durationMs)}
									</span>
								)}
							</button>

							{item.calls.map(({ call, result }) => {
								const isToolSelected = selectedToolCallId === call.id;
								const argSummary = summarizeToolArgs(call.argsJson, 64);
								const nestedCount = result?.nestedCalls?.length ?? 0;
								return (
									<button
										key={call.id}
										type="button"
										onClick={(e) => {
											e.stopPropagation();
											onSelectToolCall(item.step.entryId, call.id);
										}}
										className={cn(
											"ml-2 flex w-[calc(100%-0.5rem)] items-center gap-1.5 rounded px-1.5 py-0.5 text-left text-[11px] transition-colors",
											isToolSelected ? "bg-primary/15 text-foreground" : "hover:bg-muted/70",
										)}
									>
										{!result ? (
											<CircleDashed className="size-3 shrink-0 text-muted-foreground" />
										) : result.isError ? (
											<CircleX className="size-3 shrink-0 text-destructive" />
										) : CODE_CONTAINER_TOOLS.has(call.name) ? (
											<Code2 className="size-3 shrink-0 text-sky-500" />
										) : (
											<CircleCheck className="size-3 shrink-0 text-emerald-500" />
										)}
										<span className="shrink-0 font-mono font-medium">{call.name}</span>
										{argSummary && (
											<span className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground">
												{argSummary}
											</span>
										)}
										{!argSummary && <span className="flex-1" />}
										{nestedCount > 0 && (
											<span className="shrink-0 rounded bg-muted px-1 py-0 text-[10px] text-muted-foreground tabular-nums">
												+{nestedCount}
											</span>
										)}
										{result?.durationMs !== undefined && result.durationMs > 0 && (
											<span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
												{formatDuration(result.durationMs)}
											</span>
										)}
									</button>
								);
							})}
						</div>
					);
				}

				if (item.step.kind === "user") return null;
				const isStepSelected = selectedStepId === item.step.entryId && !selectedToolCallId;
				return (
					<button
						key={item.step.entryId}
						type="button"
						onClick={(e) => {
							e.stopPropagation();
							onSelectStep(item.step.entryId);
						}}
						className={cn(
							"flex w-full items-center gap-1.5 rounded px-1.5 py-0.5 text-left text-[11px] transition-colors",
							isStepSelected ? "bg-primary/15 text-foreground" : "hover:bg-muted/70",
						)}
					>
						<Wrench className="size-3 shrink-0 text-amber-500" />
						<span className="min-w-0 flex-1 truncate text-muted-foreground">
							{item.step.preview || t("tree.stepKind.custom")}
						</span>
					</button>
				);
			})}
		</div>
	);
}

/**
 * Vertical trajectory / outline list designed for both narrow side panels and wide expanded views.
 */
export function TrajectoryList({
	session,
	snapshot,
	loading,
	wide = false,
}: {
	session: SessionState;
	snapshot: SessionTreeSnapshot | undefined;
	loading: boolean;
	wide?: boolean;
}) {
	const { t } = useTranslation();
	const viewMode = useTreeView((s) => s.viewMode);
	const setViewMode = useTreeView((s) => s.setViewMode);
	const expandCalls = useTreeView((s) => s.expandCalls);
	const toggleExpandCalls = useTreeView((s) => s.toggleExpandCalls);
	const syncWithChat = useTreeView((s) => s.syncWithChat);
	const toggleSyncWithChat = useTreeView((s) => s.toggleSyncWithChat);
	const selectedNodeId = useTreeView((s) => s.selectedNodeId);
	const selectedStepId = useTreeView((s) => s.selectedStepId);
	const selectedToolCallId = useTreeView((s) => s.selectedToolCallId);
	const expandedNodeIds = useTreeView((s) => s.expandedNodeIds);
	const toggleNodeExpanded = useTreeView((s) => s.toggleNodeExpanded);
	const selectNode = useTreeView((s) => s.selectNode);
	const focusRequest = useTreeView((s) => s.focusRequest);
	const scrollHighlight = useTreeView((s) =>
		s.scrollHighlight?.sessionId === session.sessionId ? s.scrollHighlight.nodeId : undefined,
	);
	const requestScrollChat = useTreeView((s) => s.requestScrollChat);
	const setTreeExpanded = useSidePanel((s) => s.setTreeExpanded);

	const [query, setQuery] = useState("");
	const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
	const lastFocusNonceRef = useRef<number>(0);

	const activeRows = useMemo(() => buildActiveTrajectory(snapshot), [snapshot]);
	const outlineRows = useMemo(() => (viewMode === "outline" ? buildOutlineRows(snapshot) : []), [snapshot, viewMode]);

	const filteredActive = useMemo(() => filterTrajectoryNodes(activeRows, query), [activeRows, query]);
	const filteredOutline = useMemo(() => filterTrajectoryNodes(outlineRows, query), [outlineRows, query]);

	useEffect(() => {
		if (!focusRequest || focusRequest.sessionId !== session.sessionId) return;
		if (focusRequest.nonce === lastFocusNonceRef.current) return;
		lastFocusNonceRef.current = focusRequest.nonce;
		const el = rowRefs.current.get(focusRequest.nodeId);
		el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
	}, [focusRequest, session.sessionId]);

	const mutationsDisabled = session.readOnly || session.status === "running" || session.compacting;

	const handleSelect = useCallback(
		(nodeId: string, stepId?: string, toolCallId?: string) => {
			selectNode(nodeId, stepId, toolCallId);
			if (wide) useSidePanel.getState().show("tree");
		},
		[selectNode, wide],
	);

	const renderActiveRow = (row: ActiveTrajectoryRow) => {
		const { node, turnNumber, contextTokens, contextDelta, durationMs, siblings, activeSiblingIndex } = row;
		const isSelected = selectedNodeId === node.id;
		const isHighlighted = scrollHighlight === node.id;
		const hitRate = node.totalUsage ? cacheHitPercent(node.totalUsage) : undefined;
		const lowHit = isLowCacheHit(node.totalUsage, hitRate);
		const isMilestone = node.kind === "compaction" || node.kind === "branch_summary";

		if (isMilestone) {
			return (
				<div
					key={node.id}
					ref={(el) => {
						if (el) rowRefs.current.set(node.id, el);
						else rowRefs.current.delete(node.id);
					}}
					className={cn(
						"group flex items-center gap-2 rounded-md border border-dashed px-2.5 py-1.5 text-[11px] transition-colors",
						isSelected
							? "border-primary bg-primary/10 text-foreground"
							: "border-border/80 bg-muted/20 text-muted-foreground hover:bg-muted/40",
					)}
				>
					<button
						type="button"
						onClick={() => handleSelect(node.id)}
						className="flex min-w-0 flex-1 items-center gap-2 text-left"
					>
						<GitBranch className="size-3 shrink-0" />
						<span className="truncate font-medium">{nodeDisplayTitle(node, t)}</span>
					</button>
					{siblings && siblings.length > 1 && (
						<BranchPill
							sessionId={session.sessionId}
							siblings={siblings}
							activeIndex={activeSiblingIndex ?? 0}
							disabled={mutationsDisabled}
						/>
					)}
				</div>
			);
		}

		const isExpanded = Boolean(expandedNodeIds[node.id]) || expandCalls || query.trim().length > 0;
		const hasInnerSteps = node.llmCallCount > 0 || node.toolCallCount > 0;

		return (
			<div
				key={node.id}
				ref={(el) => {
					if (el) rowRefs.current.set(node.id, el);
					else rowRefs.current.delete(node.id);
				}}
				className={cn(
					"group rounded-lg border px-2.5 py-2 transition-colors",
					isSelected
						? "border-primary/60 bg-primary/8"
						: isHighlighted
							? "border-sky-500/60 bg-sky-500/5"
							: "border-border/70 bg-background hover:border-border hover:bg-muted/30",
				)}
			>
				<div className={cn("flex items-start gap-1.5", wide && "items-center gap-3")}>
					{hasInnerSteps ? (
						<button
							type="button"
							onClick={() => toggleNodeExpanded(node.id)}
							className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground"
							aria-label={isExpanded ? t("inspector.collapseCalls") : t("inspector.expandCalls")}
						>
							{isExpanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
						</button>
					) : (
						<span className="mt-0.5 size-4 shrink-0" />
					)}

					<button
						type="button"
						onClick={() => handleSelect(node.id)}
						className="flex min-w-0 flex-1 flex-col text-left"
					>
						<div className="flex w-full min-w-0 flex-1 items-center gap-1.5">
							{turnNumber !== undefined && (
								<span className="shrink-0 font-mono text-[10px] font-medium text-muted-foreground tabular-nums">
									#{turnNumber}
								</span>
							)}
							{(node.isError || node.aborted) && (
								<CircleAlert className={cn("size-3 shrink-0", node.isError ? "text-destructive" : "text-amber-500")} />
							)}
							<span className="min-w-0 flex-1 truncate text-xs font-medium">{nodeDisplayTitle(node, t)}</span>
							{node.label && (
								<span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-primary/10 px-1 py-0.5 text-[10px] text-primary">
									<Tag className="size-2.5" />
									<span className="max-w-16 truncate">{node.label}</span>
								</span>
							)}
						</div>

						{!wide && (
							<div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-muted-foreground tabular-nums">
								{node.toolCallCount > 0 && <span>{t("inspector.toolsShort", { count: node.toolCallCount })}</span>}
								{contextTokens !== undefined && (
									<span className="font-mono">
										{formatTokens(contextTokens)}
										{contextDelta !== undefined && contextDelta !== 0 && (
											<span
												className={cn(
													"ml-0.5",
													contextDelta < 0 ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground",
												)}
											>
												(
												{contextDelta > 0
													? `+${formatTokens(contextDelta)}`
													: `-${formatTokens(Math.abs(contextDelta))}`}
												)
											</span>
										)}
									</span>
								)}
								{hitRate !== undefined && (
									<span
										className={cn(
											"font-mono",
											lowHit ? "text-amber-600 dark:text-amber-400" : "text-emerald-600 dark:text-emerald-400",
										)}
										title={lowHit ? t("inspector.lowCacheHitHint") : t("inspector.cacheHit")}
									>
										{hitRate}%
									</span>
								)}
								{durationMs !== undefined && durationMs > 0 && (
									<span className="font-mono">{formatDuration(durationMs)}</span>
								)}
							</div>
						)}
					</button>

					{wide && siblings && siblings.length > 1 && (
						<div className="shrink-0">
							<BranchPill
								sessionId={session.sessionId}
								siblings={siblings}
								activeIndex={activeSiblingIndex ?? 0}
								disabled={mutationsDisabled}
							/>
						</div>
					)}

					{wide && (
						<div className="flex shrink-0 items-center gap-4 font-mono text-[11px] text-muted-foreground tabular-nums">
							<span className="w-16 text-right">
								{node.toolCallCount > 0 ? t("inspector.toolsShort", { count: node.toolCallCount }) : "—"}
							</span>
							<span className="w-24 text-right">{contextTokens !== undefined ? formatTokens(contextTokens) : "—"}</span>
							<span
								className={cn(
									"w-12 text-right",
									lowHit ? "text-amber-600 dark:text-amber-400" : "text-emerald-600 dark:text-emerald-400",
								)}
								title={lowHit ? t("inspector.lowCacheHitHint") : t("inspector.cacheHit")}
							>
								{hitRate !== undefined ? `${hitRate}%` : "—"}
							</span>
							<span className="w-14 text-right">
								{durationMs !== undefined && durationMs > 0 ? formatDuration(durationMs) : "—"}
							</span>
						</div>
					)}

					{!wide && node.isOnActivePath && (
						<button
							type="button"
							onClick={() => requestScrollChat(session.sessionId, node.entryIds)}
							className="mt-0.5 shrink-0 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover:opacity-100"
							title={t("inspector.locateInChat")}
						>
							<Link2 className="size-3" />
						</button>
					)}

					{!wide && siblings && siblings.length > 1 && (
						<div className="shrink-0">
							<BranchPill
								sessionId={session.sessionId}
								siblings={siblings}
								activeIndex={activeSiblingIndex ?? 0}
								disabled={mutationsDisabled}
							/>
						</div>
					)}
				</div>

				{isExpanded && hasInnerSteps && (
					<TurnCallsInline
						node={node}
						selectedStepId={isSelected ? selectedStepId : undefined}
						selectedToolCallId={isSelected ? selectedToolCallId : undefined}
						onSelectStep={(stepId) => handleSelect(node.id, stepId)}
						onSelectToolCall={(stepId, callId) => handleSelect(node.id, stepId, callId)}
					/>
				)}
			</div>
		);
	};

	const renderOutlineRow = (row: OutlineRow) => {
		const { node, depth, turnNumber, contextTokens } = row;
		const isSelected = selectedNodeId === node.id;
		return (
			<button
				key={node.id}
				type="button"
				ref={(el) => {
					if (el) rowRefs.current.set(node.id, el as unknown as HTMLDivElement);
					else rowRefs.current.delete(node.id);
				}}
				onClick={() => handleSelect(node.id)}
				style={{ paddingLeft: `${8 + Math.min(depth, 8) * 14}px` }}
				className={cn(
					"relative flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-left text-xs transition-colors",
					isSelected
						? "bg-primary/12 text-foreground"
						: node.isOnActivePath
							? "hover:bg-muted/50"
							: "text-muted-foreground opacity-75 hover:bg-muted/40 hover:opacity-100",
				)}
			>
				{depth > 0 && (
					<span
						aria-hidden="true"
						style={{ left: `${4 + Math.min(depth, 8) * 14 - 8}px` }}
						className="absolute top-0 bottom-0 w-px bg-border/70"
					/>
				)}
				<span
					className={cn(
						"size-2 shrink-0 rounded-full",
						node.isActiveLeaf
							? "bg-primary ring-2 ring-primary/25"
							: node.isOnActivePath
								? "bg-primary/70"
								: "bg-muted-foreground/40",
					)}
				/>
				{turnNumber !== undefined && (
					<span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">#{turnNumber}</span>
				)}
				<span className="min-w-0 flex-1 truncate font-medium">{nodeDisplayTitle(node, t)}</span>
				{node.label && (
					<span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-primary/10 px-1 py-0.25 text-[10px] text-primary">
						<Tag className="size-2.5" />
						{node.label}
					</span>
				)}
				{contextTokens !== undefined && (
					<span className="shrink-0 font-mono text-[10px] text-muted-foreground tabular-nums">
						{formatTokens(contextTokens)}
					</span>
				)}
			</button>
		);
	};

	const emptyList = viewMode === "trajectory" ? filteredActive.length === 0 : filteredOutline.length === 0;

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex flex-wrap items-center gap-1.5 border-b px-3 py-2">
				<div className="relative min-w-32 flex-1">
					<Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
					<Input
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						onKeyDown={(e) => {
							if (e.nativeEvent.isComposing) return;
							if (e.key === "Escape" && query) {
								e.stopPropagation();
								setQuery("");
							}
						}}
						placeholder={t("inspector.searchPlaceholder")}
						className="h-7 pr-6 pl-7 text-xs"
					/>
					{query && (
						<button
							type="button"
							onClick={() => setQuery("")}
							className="absolute top-1/2 right-1.5 -translate-y-1/2 text-muted-foreground hover:text-foreground"
							aria-label={t("inspector.clearSearch")}
						>
							<X className="size-3" />
						</button>
					)}
				</div>

				<div className="flex items-center gap-0.5">
					{viewMode === "trajectory" && (
						<Button
							variant={expandCalls ? "secondary" : "ghost"}
							size="icon-xs"
							onClick={toggleExpandCalls}
							title={expandCalls ? t("inspector.collapseCalls") : t("inspector.expandCalls")}
							aria-pressed={expandCalls}
						>
							{expandCalls ? <ChevronsDownUp /> : <ChevronsUpDown />}
						</Button>
					)}
					<Button
						variant={viewMode === "outline" ? "secondary" : "ghost"}
						size="icon-xs"
						onClick={() => setViewMode(viewMode === "trajectory" ? "outline" : "trajectory")}
						title={viewMode === "trajectory" ? t("inspector.viewOutline") : t("inspector.viewTrajectory")}
						aria-pressed={viewMode === "outline"}
					>
						{viewMode === "outline" ? <Rows3 /> : <ListTree />}
					</Button>
					<Button
						variant={syncWithChat ? "secondary" : "ghost"}
						size="icon-xs"
						onClick={toggleSyncWithChat}
						title={t("tree.syncWithChat")}
						aria-pressed={syncWithChat}
					>
						<Link2 />
					</Button>
					{!wide && (
						<Button
							variant="ghost"
							size="icon-xs"
							onClick={() => setTreeExpanded(session.sessionId)}
							title={t("tree.expandToMain")}
						>
							<Maximize2 />
						</Button>
					)}
				</div>
			</div>

			{wide && viewMode === "trajectory" && filteredActive.length > 0 && (
				<div className="flex items-center gap-3 border-b bg-muted/20 px-5 py-1.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
					<span className="flex-1">{t("inspector.colTurn")}</span>
					<span className="w-16 text-right">{t("inspector.colTools")}</span>
					<span className="w-24 text-right">{t("inspector.colContext")}</span>
					<span className="w-12 text-right">{t("inspector.colCache")}</span>
					<span className="w-14 text-right">{t("inspector.colTime")}</span>
				</div>
			)}

			<div className="min-h-0 flex-1 overflow-y-auto p-2.5">
				{loading && !snapshot ? (
					<div className="flex h-24 items-center justify-center text-xs text-muted-foreground">
						{t("common.loading")}
					</div>
				) : emptyList ? (
					<div className="flex h-24 items-center justify-center text-center text-xs text-muted-foreground">
						{query.trim() ? t("inspector.noMatches") : t("tree.empty")}
					</div>
				) : viewMode === "trajectory" ? (
					<div className={cn("space-y-1.5", wide && "px-1")}>{filteredActive.map(renderActiveRow)}</div>
				) : (
					<div className="space-y-0.5">{filteredOutline.map(renderOutlineRow)}</div>
				)}
			</div>
		</div>
	);
}
