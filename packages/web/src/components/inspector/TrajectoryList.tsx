import type { SessionState, SessionTreeNode, SessionTreeSnapshot } from "@argon/shared";
import {
	ChevronRight,
	CircleAlert,
	CircleCheck,
	CircleDashed,
	CircleX,
	Code2,
	Link2,
	Loader2,
	Maximize2,
	MoreHorizontal,
	Search,
	Tag,
	Wrench,
	X,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { BranchPill } from "@/components/inspector/BranchPill";
import { CODE_CONTAINER_TOOLS, isContinuedTurn, nodeTitle, toolCallTitle } from "@/components/inspector/labels";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuCheckboxItem,
	DropdownMenuContent,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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

/** Large inputs that barely hit the cache usually mean the prompt prefix changed. */
function isLowCacheHit(usage: SessionTreeNode["totalUsage"], hitRate: number | undefined): boolean {
	if (!usage || hitRate === undefined) return false;
	return usage.input + usage.cacheRead + usage.cacheWrite >= 4000 && hitRate < 20;
}

function formatDelta(delta: number): string {
	return delta > 0 ? `+${formatTokens(delta)}` : `−${formatTokens(Math.abs(delta))}`;
}

/** Labelled metadata joined by dots; only anomalies get a colour. */
function MetaLine({ parts, className }: { parts: ReactNode[]; className?: string }) {
	const shown = parts.filter(Boolean);
	if (shown.length === 0) return null;
	return (
		<div
			className={cn("flex flex-wrap items-center gap-x-1.5 text-[11px] text-muted-foreground tabular-nums", className)}
		>
			{shown.map((part, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: static, ordered parts
				<span key={i} className="inline-flex items-center gap-1.5">
					{i > 0 && <span aria-hidden="true">·</span>}
					{part}
				</span>
			))}
		</div>
	);
}

function ToolIcon({ name, failed, done }: { name: string; failed?: boolean; done: boolean }) {
	if (!done) return <CircleDashed className="size-3 shrink-0 text-muted-foreground" />;
	if (failed) return <CircleX className="size-3 shrink-0 text-destructive" />;
	if (CODE_CONTAINER_TOOLS.has(name)) return <Code2 className="size-3 shrink-0 text-muted-foreground" />;
	return <CircleCheck className="size-3 shrink-0 text-muted-foreground/80" />;
}

/** The requests and tool calls of one turn, shown inline under its row. */
function TurnCalls({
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
	let requestIndex = 0;
	const rowClass = (selected: boolean) =>
		cn(
			"flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-[11.5px] transition-colors",
			selected ? "bg-accent text-accent-foreground" : "hover:bg-muted/60",
		);

	return (
		<div className="mt-0.5 mb-1 ml-[1.375rem] space-y-px border-l pl-2">
			{timeline.map((item) => {
				if (item.type === "llm") {
					requestIndex += 1;
					const step = item.step;
					const hitRate = step.usage ? cacheHitPercent(step.usage) : undefined;
					const lowHit = isLowCacheHit(step.usage, hitRate);
					const text = step.fullText ? step.preview : undefined;
					return (
						<div key={step.entryId}>
							<button
								type="button"
								onClick={() => onSelectStep(step.entryId)}
								className={rowClass(selectedStepId === step.entryId && !selectedToolCallId)}
							>
								<span className="shrink-0 font-medium text-foreground/90">
									{t("inspector.requestN", { index: requestIndex })}
								</span>
								{(step.isError || step.aborted) && (
									<CircleAlert
										className={cn("size-3 shrink-0", step.isError ? "text-destructive" : "text-amber-500")}
									/>
								)}
								<span className="min-w-0 flex-1 truncate text-muted-foreground">{text}</span>
								{lowHit && hitRate !== undefined && (
									<span
										className="shrink-0 text-[11px] text-amber-600 tabular-nums dark:text-amber-400"
										title={t("inspector.lowCacheHitHint")}
									>
										{t("inspector.metaCache", { percent: hitRate })}
									</span>
								)}
								{step.durationMs !== undefined && step.durationMs > 0 && (
									<span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
										{formatDuration(step.durationMs)}
									</span>
								)}
							</button>
							{item.calls.map((pc) => {
								const { title, via } = toolCallTitle(pc);
								const nested = pc.result?.nestedCalls;
								const single = nested?.length === 1 ? nested[0] : undefined;
								const args = via
									? single
										? summarizeToolArgs(single.argsJson ?? "", 64)
										: ""
									: summarizeToolArgs(pc.call.argsJson, 64);
								return (
									<button
										key={pc.call.id}
										type="button"
										onClick={() => onSelectToolCall(step.entryId, pc.call.id)}
										className={cn(rowClass(selectedToolCallId === pc.call.id), "pl-4")}
									>
										<ToolIcon name={pc.call.name} done={Boolean(pc.result)} failed={pc.result?.isError} />
										<span className="max-w-[55%] shrink-0 truncate font-mono text-[11px] text-foreground/90">
											{title}
										</span>
										{via && (
											<span className="shrink-0 text-[10.5px] text-muted-foreground">
												{t("tools.via", { name: via })}
											</span>
										)}
										<span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-muted-foreground">
											{args}
										</span>
										{pc.result?.durationMs !== undefined && pc.result.durationMs > 0 && (
											<span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
												{formatDuration(pc.result.durationMs)}
											</span>
										)}
									</button>
								);
							})}
						</div>
					);
				}
				if (item.step.kind === "user") return null;
				return (
					<button
						key={item.step.entryId}
						type="button"
						onClick={() => onSelectStep(item.step.entryId)}
						className={rowClass(selectedStepId === item.step.entryId && !selectedToolCallId)}
					>
						<Wrench className="size-3 shrink-0 text-muted-foreground" />
						<span className="min-w-0 flex-1 truncate text-muted-foreground">
							{item.step.preview || t("tree.stepKind.custom")}
						</span>
					</button>
				);
			})}
		</div>
	);
}

function Segmented<T extends string>({
	value,
	options,
	onChange,
}: {
	value: T;
	options: { value: T; label: string }[];
	onChange: (value: T) => void;
}) {
	return (
		<div className="inline-flex shrink-0 rounded-md bg-muted p-0.5 text-[11px]">
			{options.map((option) => (
				<button
					key={option.value}
					type="button"
					aria-pressed={value === option.value}
					onClick={() => onChange(option.value)}
					className={cn(
						"rounded-[5px] px-2 py-0.5 transition-colors",
						value === option.value
							? "bg-background font-medium text-foreground shadow-xs"
							: "text-muted-foreground hover:text-foreground",
					)}
				>
					{option.label}
				</button>
			))}
		</div>
	);
}

/**
 * The turns of the session as a flat list: the active branch (with branch switchers where it forks),
 * or the whole tree as an outline. Narrow in the side panel; with columns when expanded to the main area.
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
	const rowRefs = useRef<Map<string, HTMLElement>>(new Map());
	const lastFocusNonceRef = useRef<number>(0);

	const activeRows = useMemo(() => buildActiveTrajectory(snapshot), [snapshot]);
	const outlineRows = useMemo(() => (viewMode === "outline" ? buildOutlineRows(snapshot) : []), [snapshot, viewMode]);
	const filteredActive = useMemo(() => filterTrajectoryNodes(activeRows, query), [activeRows, query]);
	const filteredOutline = useMemo(() => filterTrajectoryNodes(outlineRows, query), [outlineRows, query]);

	useEffect(() => {
		if (!focusRequest || focusRequest.sessionId !== session.sessionId) return;
		if (focusRequest.nonce === lastFocusNonceRef.current) return;
		lastFocusNonceRef.current = focusRequest.nonce;
		rowRefs.current.get(focusRequest.nodeId)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
	}, [focusRequest, session.sessionId]);

	const mutationsDisabled = session.readOnly || session.status === "running" || session.compacting;
	const searching = query.trim().length > 0;

	const handleSelect = useCallback(
		(nodeId: string, stepId?: string, toolCallId?: string) => {
			selectNode(nodeId, stepId, toolCallId);
			if (wide) useSidePanel.getState().show("tree");
		},
		[selectNode, wide],
	);

	const setRowRef = (id: string) => (el: HTMLElement | null) => {
		if (el) rowRefs.current.set(id, el);
		else rowRefs.current.delete(id);
	};

	const renderMilestone = (row: ActiveTrajectoryRow) => {
		const { node, siblings, activeSiblingIndex } = row;
		const isSelected = selectedNodeId === node.id;
		return (
			<div key={node.id} ref={setRowRef(node.id)} className="flex items-center gap-2 px-1.5 py-1.5">
				<span className="h-px flex-1 bg-border" />
				<button
					type="button"
					onClick={() => handleSelect(node.id)}
					className={cn(
						"shrink-0 rounded-full px-2 py-0.5 text-[11px] transition-colors",
						isSelected
							? "bg-accent text-accent-foreground"
							: "text-muted-foreground hover:bg-muted hover:text-foreground",
					)}
				>
					{nodeTitle(node, t)}
				</button>
				<span className="h-px flex-1 bg-border" />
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
	};

	const renderTurn = (row: ActiveTrajectoryRow) => {
		const { node, turnNumber, contextTokens, contextDelta, durationMs, siblings, activeSiblingIndex } = row;
		if (node.kind === "compaction" || node.kind === "branch_summary") return renderMilestone(row);

		const isSelected = selectedNodeId === node.id && !selectedStepId && !selectedToolCallId;
		const containsSelection = selectedNodeId === node.id;
		const isHighlighted = scrollHighlight === node.id;
		const isRunning = node.isActiveLeaf && session.status === "running";
		const hitRate = node.totalUsage ? cacheHitPercent(node.totalUsage) : undefined;
		const lowHit = isLowCacheHit(node.totalUsage, hitRate);
		const hasInner = node.llmCallCount > 0 || node.toolCallCount > 0;
		const isExpanded = hasInner && (Boolean(expandedNodeIds[node.id]) || expandCalls || searching);
		const continued = isContinuedTurn(node);

		const cachePart =
			hitRate !== undefined ? (
				<span
					key="cache"
					className={cn(lowHit && "text-amber-600 dark:text-amber-400")}
					title={lowHit ? t("inspector.lowCacheHitHint") : t("inspector.cacheHit")}
				>
					{t("inspector.metaCache", { percent: hitRate })}
				</span>
			) : null;

		return (
			<div key={node.id} ref={setRowRef(node.id)} className="relative">
				{node.isActiveLeaf && (
					<span aria-hidden="true" className="absolute top-1.5 bottom-1.5 left-0 w-0.5 rounded-full bg-primary" />
				)}
				<div
					className={cn(
						"group flex items-start gap-0.5 rounded-md py-1.5 pr-1.5 pl-1 transition-colors",
						isSelected ? "bg-accent" : isHighlighted ? "bg-muted/70" : "hover:bg-muted/50",
					)}
				>
					{hasInner ? (
						<button
							type="button"
							onClick={() => toggleNodeExpanded(node.id)}
							aria-expanded={isExpanded}
							aria-label={isExpanded ? t("inspector.collapseCalls") : t("inspector.expandCalls")}
							className="mt-px flex size-[18px] shrink-0 items-center justify-center rounded text-muted-foreground/70 hover:bg-muted hover:text-foreground"
						>
							<ChevronRight className={cn("size-3.5 transition-transform", isExpanded && "rotate-90")} />
						</button>
					) : (
						<span className="size-[18px] shrink-0" />
					)}

					<button
						type="button"
						onClick={() => handleSelect(node.id)}
						className="flex min-w-0 flex-1 items-start gap-1.5 text-left"
					>
						<span className="w-5 shrink-0 pt-px text-right text-[11px] text-muted-foreground tabular-nums">
							{turnNumber}
						</span>
						<span className="min-w-0 flex-1">
							<span className="flex min-w-0 items-center gap-1.5">
								<span
									className={cn(
										"min-w-0 flex-1 truncate text-[13px] leading-5",
										continued ? "text-muted-foreground italic" : "text-foreground",
									)}
								>
									{continued && <span className="not-italic">↳ </span>}
									{nodeTitle(node, t)}
								</span>
								{isRunning && <Loader2 className="size-3 shrink-0 animate-spin text-primary" />}
								{!isRunning && (node.isError || node.aborted) && (
									<CircleAlert
										className={cn("size-3 shrink-0", node.isError ? "text-destructive" : "text-amber-500")}
									/>
								)}
								{node.label && (
									<span className="inline-flex max-w-24 shrink-0 items-center gap-0.5 rounded bg-primary/10 px-1 py-px text-[10.5px] text-primary">
										<Tag className="size-2.5 shrink-0" />
										<span className="truncate">{node.label}</span>
									</span>
								)}
								{durationMs !== undefined && durationMs > 0 && (
									<span
										className={cn("shrink-0 text-[11px] text-muted-foreground tabular-nums", wide && "@2xl:hidden")}
									>
										{formatDuration(durationMs)}
									</span>
								)}
							</span>
							{
								<MetaLine
									className={cn("mt-0.5", wide && "@2xl:hidden")}
									parts={[
										node.toolCallCount > 0 ? t("inspector.toolsShort", { count: node.toolCallCount }) : null,
										contextTokens !== undefined ? (
											<span key="context">
												{t("inspector.metaContext", { tokens: formatTokens(contextTokens) })}
												{contextDelta !== undefined && contextDelta !== 0 && (
													<span className="ml-1 opacity-75">{formatDelta(contextDelta)}</span>
												)}
											</span>
										) : null,
										cachePart,
									]}
								/>
							}
						</span>
					</button>

					{wide && (
						<div className="hidden shrink-0 items-center gap-3 pt-0.5 text-[12px] text-muted-foreground tabular-nums @2xl:flex">
							<span className="w-14 text-right">{node.toolCallCount > 0 ? node.toolCallCount : "—"}</span>
							<span className="w-16 text-right text-foreground/85">
								{contextTokens !== undefined ? formatTokens(contextTokens) : "—"}
							</span>
							<span className="w-16 text-right">
								{contextDelta !== undefined && contextDelta !== 0 ? formatDelta(contextDelta) : "—"}
							</span>
							<span
								className={cn("w-14 text-right", lowHit && "text-amber-600 dark:text-amber-400")}
								title={lowHit ? t("inspector.lowCacheHitHint") : undefined}
							>
								{hitRate !== undefined ? `${hitRate}%` : "—"}
							</span>
							<span className="w-16 text-right">
								{durationMs !== undefined && durationMs > 0 ? formatDuration(durationMs) : "—"}
							</span>
						</div>
					)}

					<div
						className={cn("flex shrink-0 items-center gap-0.5 pt-px", wide && "@2xl:w-20 @2xl:justify-end @2xl:pt-0")}
					>
						{node.isOnActivePath && (
							<button
								type="button"
								onClick={() => requestScrollChat(session.sessionId, node.entryIds)}
								className="flex size-5 items-center justify-center rounded text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100"
								title={t("inspector.locateInChat")}
								aria-label={t("inspector.locateInChat")}
							>
								<Link2 className="size-3" />
							</button>
						)}
						{siblings && siblings.length > 1 && (
							<BranchPill
								sessionId={session.sessionId}
								siblings={siblings}
								activeIndex={activeSiblingIndex ?? 0}
								disabled={mutationsDisabled}
							/>
						)}
					</div>
				</div>

				{isExpanded && (
					<TurnCalls
						node={node}
						selectedStepId={containsSelection ? selectedStepId : undefined}
						selectedToolCallId={containsSelection ? selectedToolCallId : undefined}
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
		const indent = Math.min(depth, 8) * 14;
		return (
			<button
				key={node.id}
				type="button"
				ref={setRowRef(node.id)}
				onClick={() => handleSelect(node.id)}
				style={{ paddingLeft: `${8 + indent}px` }}
				className={cn(
					"relative flex w-full items-center gap-2 rounded-md py-1 pr-2 text-left text-[12.5px] transition-colors",
					isSelected ? "bg-accent" : "hover:bg-muted/50",
					!node.isOnActivePath && !isSelected && "text-muted-foreground",
				)}
			>
				{depth > 0 && (
					<span
						aria-hidden="true"
						style={{ left: `${indent - 2}px` }}
						className="absolute top-0 bottom-0 w-px bg-border"
					/>
				)}
				<span
					className={cn(
						"size-1.5 shrink-0 rounded-full",
						node.isActiveLeaf
							? "bg-primary ring-2 ring-primary/25"
							: node.isOnActivePath
								? "bg-primary/60"
								: "bg-muted-foreground/40",
					)}
				/>
				{turnNumber !== undefined && (
					<span className="w-5 shrink-0 text-right text-[11px] text-muted-foreground tabular-nums">{turnNumber}</span>
				)}
				<span className="min-w-0 flex-1 truncate">{nodeTitle(node, t)}</span>
				{node.label && (
					<span className="inline-flex shrink-0 items-center gap-0.5 rounded bg-primary/10 px-1 py-px text-[10.5px] text-primary">
						<Tag className="size-2.5" />
						{node.label}
					</span>
				)}
				{contextTokens !== undefined && (
					<span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">{formatTokens(contextTokens)}</span>
				)}
			</button>
		);
	};

	const rows = viewMode === "trajectory" ? filteredActive : filteredOutline;

	return (
		<div className="@container flex min-h-0 flex-1 flex-col">
			<div className="flex items-center gap-1.5 px-3 pt-2 pb-1.5">
				<div className="relative min-w-0 flex-1">
					<Search className="pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2 text-muted-foreground" />
					<input
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						onKeyDown={(e) => {
							if (e.nativeEvent.isComposing) return;
							if (e.key === "Escape" && query) {
								e.stopPropagation();
								setQuery("");
							}
						}}
						placeholder={t("inspector.filterPlaceholder")}
						aria-label={t("inspector.searchPlaceholder")}
						className="h-7 w-full rounded-md bg-muted/60 pr-6 pl-7 text-xs outline-none placeholder:text-muted-foreground focus:bg-muted focus-visible:ring-1 focus-visible:ring-ring"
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
				<Segmented
					value={viewMode}
					onChange={setViewMode}
					options={[
						{ value: "trajectory", label: t("inspector.viewActive") },
						{ value: "outline", label: t("inspector.viewTree") },
					]}
				/>
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<Button
							variant="ghost"
							size="icon-xs"
							aria-label={t("inspector.moreOptions")}
							title={t("inspector.moreOptions")}
						>
							<MoreHorizontal />
						</Button>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="end" className="w-52">
						<DropdownMenuCheckboxItem
							checked={expandCalls}
							disabled={viewMode !== "trajectory"}
							onCheckedChange={toggleExpandCalls}
						>
							{t("inspector.expandAllCalls")}
						</DropdownMenuCheckboxItem>
						<DropdownMenuCheckboxItem checked={syncWithChat} onCheckedChange={toggleSyncWithChat}>
							{t("inspector.syncScroll")}
						</DropdownMenuCheckboxItem>
					</DropdownMenuContent>
				</DropdownMenu>
				{!wide && (
					<Button
						variant="ghost"
						size="icon-xs"
						onClick={() => setTreeExpanded(session.sessionId)}
						title={t("tree.expandToMain")}
						aria-label={t("tree.expandToMain")}
					>
						<Maximize2 />
					</Button>
				)}
			</div>

			{wide && viewMode === "trajectory" && filteredActive.length > 0 && (
				<div className="hidden items-center gap-3 border-b px-4 pb-1.5 text-[11px] text-muted-foreground @2xl:flex">
					<span className="flex-1 pl-11">{t("inspector.colTurn")}</span>
					<span className="w-14 text-right">{t("inspector.colTools")}</span>
					<span className="w-16 text-right">{t("inspector.colContext")}</span>
					<span className="w-16 text-right">{t("inspector.colDelta")}</span>
					<span className="w-14 text-right">{t("inspector.colCache")}</span>
					<span className="w-16 text-right">{t("inspector.colTime")}</span>
					<span className="w-20" />
				</div>
			)}

			<div className={cn("min-h-0 flex-1 overflow-y-auto px-2 pb-3", wide && "px-3")}>
				{loading && !snapshot ? (
					<div className="flex h-24 items-center justify-center text-xs text-muted-foreground">
						{t("common.loading")}
					</div>
				) : rows.length === 0 ? (
					<div className="flex h-24 items-center justify-center text-center text-xs text-muted-foreground">
						{searching ? t("inspector.noMatches") : t("tree.empty")}
					</div>
				) : viewMode === "trajectory" ? (
					<div className="space-y-px">{filteredActive.map(renderTurn)}</div>
				) : (
					<div className="space-y-px">{filteredOutline.map(renderOutlineRow)}</div>
				)}
			</div>
		</div>
	);
}
