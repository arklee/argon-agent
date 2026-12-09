import type { SessionState, SubagentRecord, SubagentRunItem } from "@argon/shared";
import {
	AlertCircle,
	CheckCircle2,
	ChevronDown,
	ChevronRight,
	Clock,
	Loader2,
	Maximize2,
	Square,
	X,
	XCircle,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SubagentRunBadge } from "@/components/AgentBadge";
import { ContextMeter } from "@/components/ContextMeter";
import { InteractionCard } from "@/components/InteractionCard";
import { SubagentSteer, useCanSteerSubagent } from "@/components/SubagentSteer";
import { Transcript } from "@/components/Transcript";
import { Button } from "@/components/ui/button";
import { formatTokens, thinkingLevelLabel } from "@/lib/format";
import { stopSubagents, subagentParentOf, useAsyncSubagents } from "@/lib/subagents";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";
import {
	SUBAGENT_DETAIL_DEFAULT_HEIGHT,
	SUBAGENT_DETAIL_MIN_HEIGHT,
	SUBAGENT_LIST_COLLAPSE_ENTER,
	SUBAGENT_LIST_COLLAPSE_EXIT,
	SUBAGENT_LIST_MIN_HEIGHT,
	useSidePanel,
} from "@/stores/side-panel";
import { findToolCallBlock } from "@/tools";

interface SessionSubagentEntry {
	key: string;
	run: SubagentRunItem;
}

const RECORD_STATUS: Record<SubagentRecord["status"], SubagentRunItem["status"]> = {
	queued: "queued",
	running: "running",
	completed: "done",
	failed: "failed",
	stopped: "aborted",
	interrupted: "aborted",
};

/** Records are replaced on change, so the view of one keeps its identity until the record changes. */
const recordRuns = new WeakMap<SubagentRecord, SubagentRunItem>();

function runOfRecord(record: SubagentRecord): SubagentRunItem {
	let run = recordRuns.get(record);
	if (!run) {
		run = {
			agent: record.agent,
			agentDisplayName: record.agentDisplayName,
			agentColor: record.agentColor,
			runName: record.handle.toLowerCase() === record.agent.toLowerCase() ? undefined : record.handle,
			task: record.description,
			status: RECORD_STATUS[record.status],
			sessionId: record.sessionId,
			sessionPath: record.sessionPath,
			model: record.model,
			thinkingLevel: record.thinkingLevel,
			tokens: record.tokens,
			durationMs: record.startedAt ? (record.endedAt ?? Date.now()) - record.startedAt : undefined,
			changedFileCount: record.changedFiles?.length,
			failedCommandCount: record.failedCommands,
			error: record.error,
		};
		recordRuns.set(record, run);
	}
	return run;
}

function collectSessionSubagents(session: SessionState | undefined): SessionSubagentEntry[] {
	if (!session) return [];
	// Background subagents (D47): the session keeps its own list.
	if (session.subagents) return session.subagents.map((record) => ({ key: record.id, run: runOfRecord(record) }));
	const entries: SessionSubagentEntry[] = [];
	const seenToolIds = new Set<string>();

	const pushTool = (toolCallId: string) => {
		if (seenToolIds.has(toolCallId)) return;
		seenToolIds.add(toolCallId);
		const display = session.tools[toolCallId]?.display;
		if (display?.kind !== "subagent") return;
		display.runs.forEach((run, index) => {
			entries.push({ key: run.sessionId ?? `${toolCallId}:${index}`, run });
		});
	};

	for (const item of session.items) {
		if (item.kind !== "assistant") continue;
		for (const block of item.blocks) {
			if (block?.type === "toolCall") pushTool(block.toolCallId);
		}
	}
	for (const toolCallId of Object.keys(session.tools)) {
		pushTool(toolCallId);
	}
	return entries;
}

/**
 * Resolve the owning parent session when the user is currently inspecting a read-only subagent,
 * so the side panel stays populated and lets them jump between sibling subagents.
 */
function sameEntries(a: SessionSubagentEntry[], b: SessionSubagentEntry[]): boolean {
	return a.length === b.length && a.every((e, i) => e.key === b[i]?.key && e.run === b[i]?.run);
}

/**
 * Subscribes to the owner's subagent runs only: the result keeps its identity while the runs are unchanged,
 * so per-event changes elsewhere in a streaming session do not re-render the panel or its badge.
 */
function useSubagentOwnerSession(): {
	ownerId: string | undefined;
	entries: SessionSubagentEntry[];
	viewingChildId?: string;
} {
	const activeId = useApp((s) =>
		s.activeSessionId && s.sessionStates[s.activeSessionId] ? s.activeSessionId : undefined,
	);
	const readOnly = useApp((s) => Boolean(activeId && s.sessionStates[activeId]?.readOnly));
	const parentId = useApp((s) =>
		activeId && readOnly
			? (s.subagentParents[activeId]?.sessionId ?? s.sessionStates[activeId]?.parentSessionId)
			: undefined,
	);
	const hasParent = useApp((s) => Boolean(parentId && s.sessionStates[parentId]));
	const viewingChild = readOnly && hasParent;
	const ownerId = viewingChild ? parentId : activeId;
	const cached = useRef<SessionSubagentEntry[]>([]);
	const entries = useApp((s) => {
		const next = collectSessionSubagents(ownerId ? s.sessionStates[ownerId] : undefined);
		if (!sameEntries(cached.current, next)) cached.current = next;
		return cached.current;
	});
	return { ownerId, entries, viewingChildId: viewingChild ? activeId : undefined };
}

export function useSessionSubagentsSummary(): { activeCount: number; totalCount: number } {
	const { entries } = useSubagentOwnerSession();
	return useMemo(() => {
		const activeCount = entries.filter((e) => e.run.status === "running" || e.run.status === "queued").length;
		return { activeCount, totalCount: entries.length };
	}, [entries]);
}

function shortModelName(model: string): string {
	const slash = model.indexOf("/");
	return slash > 0 ? model.slice(slash + 1) : model;
}

function formatDuration(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	const sec = ms / 1000;
	if (sec < 60) return `${sec.toFixed(1)}s`;
	return `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
}

function StatusIcon({ status }: { status: SubagentRunItem["status"] }) {
	switch (status) {
		case "running":
			return <Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />;
		case "queued":
			return <Clock className="size-3.5 shrink-0 text-muted-foreground" />;
		case "done":
			return <CheckCircle2 className="size-3.5 shrink-0 text-emerald-500" />;
		case "failed":
			return <XCircle className="size-3.5 shrink-0 text-destructive" />;
		case "aborted":
			return <AlertCircle className="size-3.5 shrink-0 text-amber-500" />;
	}
}

function RunRow({
	entry,
	selected,
	onOpen,
}: {
	entry: SessionSubagentEntry;
	selected: boolean;
	onOpen: (entry: SessionSubagentEntry) => void;
}) {
	const { t } = useTranslation();
	const { run } = entry;
	const clickable = Boolean(run.sessionPath);
	const firstLine = (run.task.trim().split(/\r?\n/, 1)[0] ?? "").trim();
	const statusText = t(`tools.subagent.status.${run.status}`);

	const modelText = run.model
		? run.thinkingLevel && run.thinkingLevel !== "off"
			? `${shortModelName(run.model)} (${thinkingLevelLabel(run.thinkingLevel, t)})`
			: shortModelName(run.model)
		: run.thinkingLevel && run.thinkingLevel !== "off"
			? thinkingLevelLabel(run.thinkingLevel, t)
			: undefined;

	const metaParts: string[] = [];
	if (run.status !== "done") metaParts.push(statusText);
	if (modelText) metaParts.push(modelText);
	if (run.tokens) metaParts.push(t("context.tokens", { tokens: formatTokens(run.tokens) }));
	if (run.changedFileCount) metaParts.push(t("tools.subagent.filesChanged", { count: run.changedFileCount }));

	return (
		<button
			type="button"
			disabled={!clickable}
			title={clickable ? t("tools.subagent.openTranscript") : statusText}
			onClick={() => {
				if (run.sessionPath) onOpen(entry);
			}}
			className={cn(
				"flex w-full items-start gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors",
				selected && "bg-muted",
				clickable ? "cursor-pointer hover:bg-muted/80" : "cursor-default opacity-80",
			)}
		>
			<span className="mt-0.5">
				<StatusIcon status={run.status} />
			</span>
			<div className="min-w-0 flex-1 space-y-1">
				<div className="flex items-center gap-1.5">
					<SubagentRunBadge run={run} />
					<span className="min-w-0 flex-1 truncate font-medium text-foreground">{firstLine || statusText}</span>
					{run.durationMs ? (
						<span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">
							{formatDuration(run.durationMs)}
						</span>
					) : null}
					{clickable && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
				</div>
				{metaParts.length > 0 && (
					<div
						className="truncate text-[11px] text-muted-foreground"
						title={run.model ? `${run.model} · ${metaParts.join(" · ")}` : metaParts.join(" · ")}
					>
						{metaParts.join(" · ")}
					</div>
				)}
				{run.status === "failed" && run.error && (
					<div className="truncate text-[11px] text-destructive" title={run.error}>
						{run.error}
					</div>
				)}
			</div>
		</button>
	);
}

function SubagentList({
	active,
	finished,
	selectedKey,
	selectedSessionId,
	onOpen,
}: {
	active: SessionSubagentEntry[];
	finished: SessionSubagentEntry[];
	selectedKey?: string;
	selectedSessionId?: string;
	onOpen: (entry: SessionSubagentEntry) => void;
}) {
	const { t } = useTranslation();
	const isSelected = (entry: SessionSubagentEntry) =>
		Boolean(
			(selectedSessionId && entry.run.sessionId === selectedSessionId) || (selectedKey && entry.key === selectedKey),
		);

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex shrink-0 items-center justify-between border-b px-3 py-2 text-[11px] text-muted-foreground">
				<span>{t("tools.subagent.panelTitle")}</span>
				<span>
					{active.length > 0
						? t("tools.subagent.panelSummaryActive", { running: active.length, finished: finished.length })
						: t("tools.subagent.panelSummaryDone", { count: finished.length })}
				</span>
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto p-2">
				{active.length > 0 && (
					<div className="mb-3">
						<div className="px-2.5 pb-1 text-[11px] font-medium text-muted-foreground">
							{t("tools.subagent.sectionRunning")}
						</div>
						<div className="space-y-0.5">
							{active.map((entry) => (
								<RunRow key={entry.key} entry={entry} selected={isSelected(entry)} onOpen={onOpen} />
							))}
						</div>
					</div>
				)}
				{finished.length > 0 && (
					<div>
						{active.length > 0 && (
							<div className="px-2.5 pb-1 text-[11px] font-medium text-muted-foreground">
								{t("tools.subagent.sectionFinished")}
							</div>
						)}
						<div className="space-y-0.5">
							{finished.map((entry) => (
								<RunRow key={entry.key} entry={entry} selected={isSelected(entry)} onOpen={onOpen} />
							))}
						</div>
					</div>
				)}
			</div>
		</div>
	);
}

function SubagentSplitHandle({
	label,
	size,
	min,
	max,
	onResize,
	onReset,
	onResizingChange,
}: {
	label: string;
	size: number;
	min: number;
	max: number;
	onResize(size: number): void;
	onReset(): void;
	onResizingChange(resizing: boolean): void;
}) {
	const [resizing, setResizing] = useState(false);
	const setBoth = (next: boolean) => {
		setResizing(next);
		onResizingChange(next);
	};

	return (
		<div className="relative z-20 h-0 shrink-0">
			{/* biome-ignore lint/a11y/useSemanticElements: a focusable separator is the ARIA window splitter pattern. */}
			<div
				role="separator"
				aria-orientation="horizontal"
				aria-label={label}
				aria-valuemin={min}
				aria-valuemax={max}
				aria-valuenow={Math.round(size)}
				tabIndex={0}
				className={cn(
					"absolute inset-x-0 -top-1 h-2 cursor-row-resize outline-none after:absolute after:inset-x-0 after:top-[3px] after:h-0.5",
					"after:transition-colors hover:after:bg-ring/50 focus-visible:after:bg-ring",
					resizing && "after:bg-ring/50",
				)}
				onDoubleClick={onReset}
				onKeyDown={(event) => {
					const delta = event.key === "ArrowUp" ? 16 : event.key === "ArrowDown" ? -16 : 0;
					if (!delta) return;
					event.preventDefault();
					onResize(size + delta);
				}}
				onPointerDown={(event) => {
					if (event.button !== 0) return;
					event.preventDefault();
					const handle = event.currentTarget;
					handle.setPointerCapture(event.pointerId);
					const startPos = event.clientY;
					const startSize = size;
					setBoth(true);
					const body = document.body.style;
					const restore = { cursor: body.cursor, userSelect: body.userSelect };
					body.cursor = "row-resize";
					body.userSelect = "none";
					const onMove = (move: PointerEvent) => {
						onResize(startSize + (startPos - move.clientY));
					};
					const onEnd = (end: PointerEvent) => {
						if (end.type === "pointerup" && end.clientY !== startPos) onMove(end);
						handle.removeEventListener("pointermove", onMove);
						handle.removeEventListener("pointerup", onEnd);
						handle.removeEventListener("pointercancel", onEnd);
						body.cursor = restore.cursor;
						body.userSelect = restore.userSelect;
						setBoth(false);
					};
					handle.addEventListener("pointermove", onMove);
					handle.addEventListener("pointerup", onEnd);
					handle.addEventListener("pointercancel", onEnd);
				}}
			/>
		</div>
	);
}

function SubagentDetailPane({
	session,
	entry,
	loading,
	onExpand,
	onClose,
}: {
	session: SessionState | undefined;
	entry: SessionSubagentEntry | undefined;
	loading: boolean;
	onExpand: () => void;
	onClose: () => void;
}) {
	const { t } = useTranslation();
	const abort = useApp((s) => s.abort);
	const respond = useApp((s) => s.respond);
	const writable = useApp(
		(s) => Boolean(session) && s.connection?.status === "connected" && !s.syncingSessions[session?.sessionId ?? ""],
	);
	const asyncSubagents = useAsyncSubagents();

	const taskTitle = entry
		? (entry.run.task.trim().split(/\r?\n/, 1)[0] ?? "").trim()
		: (session?.name ?? t("common.untitledSession"));
	const status: SubagentRunItem["status"] = entry
		? entry.run.status
		: session?.status === "running"
			? "running"
			: "done";

	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background">
			<div className="flex h-9 shrink-0 items-center gap-1.5 border-b px-2.5">
				<StatusIcon status={status} />
				{entry ? (
					<SubagentRunBadge run={entry.run} />
				) : session?.subagent?.agent ? (
					<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground">
						{session.subagent.agent}
					</span>
				) : null}
				<span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
					{taskTitle || t("common.untitledSession")}
				</span>
				<div className="flex shrink-0 items-center gap-0.5">
					{session?.sessionPath && (
						<Button
							type="button"
							variant="ghost"
							size="icon-xs"
							title={t("tools.subagent.expandToMain")}
							aria-label={t("tools.subagent.expandToMain")}
							onClick={onExpand}
						>
							<Maximize2 className="size-3.5" />
						</Button>
					)}
					<Button
						type="button"
						variant="ghost"
						size="icon-xs"
						title={t("tools.subagent.closeDetail")}
						aria-label={t("tools.subagent.closeDetail")}
						onClick={onClose}
					>
						<X className="size-3.5" />
					</Button>
				</div>
			</div>

			{!session ? (
				<div className="flex flex-1 items-center justify-center gap-2 p-4 text-xs text-muted-foreground">
					{loading && <Loader2 className="size-3.5 animate-spin" />}
					<span>{t("tools.subagent.loadingSession")}</span>
				</div>
			) : (
				<>
					<Transcript key={`subagent-transcript:${session.sessionId}`} session={session} compact />
					{session.pendingInteractions.length > 0 && (
						<fieldset
							disabled={!writable}
							aria-busy={!writable}
							className="w-full min-w-0 space-y-2 px-3 pb-2 disabled:opacity-60"
						>
							{session.pendingInteractions.map((interaction) => (
								<InteractionCard
									key={interaction.id}
									interaction={interaction}
									toolCall={
										interaction.kind === "tool_approval"
											? findToolCallBlock(session.items, interaction.toolCallId)
											: undefined
									}
									onRespond={(response) => void respond(interaction.id, response, session.sessionId)}
								/>
							))}
						</fieldset>
					)}
					<div className="shrink-0 space-y-1.5 border-t px-2.5 py-2">
						<div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
							<div className="flex min-w-0 flex-wrap items-center gap-1.5">
								{session.model && (
									<span
										className="max-w-36 truncate font-mono text-foreground/80"
										title={`${session.model.provider}/${session.model.id}`}
									>
										{session.model.id}
									</span>
								)}
								{session.thinkingLevel && session.thinkingLevel !== "off" && (
									<span className="rounded bg-muted/70 px-1 py-0.5">
										{thinkingLevelLabel(session.thinkingLevel, t)}
									</span>
								)}
								{session.contextUsage ? (
									<ContextMeter session={session} />
								) : session.lastUsage?.totalTokens ? (
									<span className="tabular-nums">
										{t("context.tokens", { tokens: formatTokens(session.lastUsage.totalTokens) })}
									</span>
								) : null}
							</div>
							{session.status === "running" && (
								<Button
									type="button"
									variant="destructive"
									size="xs"
									className="shrink-0"
									onClick={() => {
										const parent = asyncSubagents ? subagentParentOf(session) : undefined;
										if (parent) void stopSubagents(parent.parentSessionId, parent.id);
										else void abort(session.sessionId);
									}}
								>
									<Square className="mr-1 size-2.5 fill-current" />
									{t("tools.subagent.stop")}
								</Button>
							)}
						</div>
						<PanelSteer session={session} />
					</div>
				</>
			)}
		</div>
	);
}

/** Right side-panel tab listing all running and finished subagents in the current session. */
export function SubagentsTab(_props: { cwd: string }) {
	const { t } = useTranslation();
	const inspectSubagentSession = useApp((s) => s.inspectSubagentSession);
	const openSubagentSession = useApp((s) => s.openSubagentSession);
	const { ownerId, entries: ownerEntries, viewingChildId } = useSubagentOwnerSession();

	const inspectedChildId = useSidePanel((s) => (ownerId ? s.subagentDetailByParent[ownerId] : undefined));
	const setSubagentDetail = useSidePanel((s) => s.setSubagentDetail);
	const detailHeight = useSidePanel((s) => s.subagentDetailHeight);
	const setDetailHeight = useSidePanel((s) => s.setSubagentDetailHeight);
	const inspectedSession = useApp((s) => (inspectedChildId ? s.sessionStates[inspectedChildId] : undefined));

	const containerRef = useRef<HTMLDivElement>(null);
	const [containerHeight, setContainerHeight] = useState(0);
	const [resizing, setResizing] = useState(false);
	const [listCollapsed, setListCollapsed] = useState(false);
	const [loadingKey, setLoadingKey] = useState<string>();

	const { all, active, finished, total } = useMemo(() => {
		const entries = ownerEntries;
		const activeList: SessionSubagentEntry[] = [];
		const finishedList: SessionSubagentEntry[] = [];
		for (const entry of entries) {
			if (entry.run.status === "running" || entry.run.status === "queued") activeList.push(entry);
			else finishedList.push(entry);
		}
		return { all: entries, active: activeList, finished: finishedList.reverse(), total: entries.length };
	}, [ownerEntries]);

	const inspectedEntry = useMemo(
		() =>
			all.find(
				(e) => (inspectedChildId && e.run.sessionId === inspectedChildId) || (loadingKey && e.key === loadingKey),
			),
		[all, inspectedChildId, loadingKey],
	);

	const showDetail = !viewingChildId && Boolean((ownerId && inspectedSession) || loadingKey);

	useEffect(() => {
		if (!showDetail) {
			setContainerHeight(0);
			setListCollapsed(false);
			return;
		}
		const el = containerRef.current;
		if (!el) return;
		const measure = () => setContainerHeight(el.clientHeight);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, [showDetail]);

	const maxDetailHeight =
		containerHeight > 0 ? Math.max(SUBAGENT_DETAIL_MIN_HEIGHT, containerHeight - SUBAGENT_LIST_MIN_HEIGHT) : 480;
	const minDetailHeight = Math.min(SUBAGENT_DETAIL_MIN_HEIGHT, maxDetailHeight);
	const clampedHeight = Math.min(
		maxDetailHeight,
		Math.max(minDetailHeight, detailHeight ?? SUBAGENT_DETAIL_DEFAULT_HEIGHT),
	);

	useEffect(() => {
		if (!showDetail || containerHeight <= 0) {
			setListCollapsed(false);
			return;
		}
		const listHeight = containerHeight - clampedHeight;
		setListCollapsed((prev) => {
			if (listHeight < SUBAGENT_LIST_COLLAPSE_ENTER) return true;
			if (listHeight >= SUBAGENT_LIST_COLLAPSE_EXIT) return false;
			return prev;
		});
	}, [showDetail, containerHeight, clampedHeight]);

	const handleInspect = async (entry: SessionSubagentEntry) => {
		const path = entry.run.sessionPath;
		if (!path || !ownerId) return;
		setLoadingKey(entry.key);
		try {
			const state = await inspectSubagentSession(path);
			if (state) setSubagentDetail(ownerId, state.sessionId);
		} finally {
			setLoadingKey((current) => (current === entry.key ? undefined : current));
		}
	};

	if (total === 0) {
		return (
			<div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-muted-foreground">
				{t("tools.subagent.empty")}
			</div>
		);
	}

	// Main screen is currently showing an expanded subagent: show only the sibling list in the side panel.
	if (viewingChildId) {
		return (
			<SubagentList
				active={active}
				finished={finished}
				selectedSessionId={viewingChildId}
				onOpen={(entry) => {
					if (entry.run.sessionPath) void openSubagentSession(entry.run.sessionPath);
				}}
			/>
		);
	}

	if (!showDetail) {
		return (
			<SubagentList
				active={active}
				finished={finished}
				selectedSessionId={inspectedChildId}
				onOpen={(entry) => void handleInspect(entry)}
			/>
		);
	}

	const compactTitle = inspectedEntry
		? (inspectedEntry.run.task.trim().split(/\r?\n/, 1)[0] ?? "").trim()
		: (inspectedSession?.name ?? t("common.untitledSession"));
	const compactStatus: SubagentRunItem["status"] = inspectedEntry
		? inspectedEntry.run.status
		: inspectedSession?.status === "running"
			? "running"
			: "done";

	return (
		<div ref={containerRef} className={cn("flex min-h-0 flex-1 flex-col overflow-hidden", resizing && "select-none")}>
			{listCollapsed ? (
				<div className="flex h-10 shrink-0 items-center gap-1.5 bg-muted/30 px-2.5 text-xs">
					<StatusIcon status={compactStatus} />
					{inspectedEntry && <SubagentRunBadge run={inspectedEntry.run} />}
					<span className="min-w-0 flex-1 truncate font-medium text-foreground">
						{compactTitle || t("common.untitledSession")}
					</span>
					<span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">({total})</span>
					<Button
						type="button"
						variant="ghost"
						size="icon-xs"
						title={t("tools.subagent.showList")}
						aria-label={t("tools.subagent.showList")}
						onClick={() => {
							const expandedListDetail =
								containerHeight > 0
									? Math.max(minDetailHeight, Math.min(SUBAGENT_DETAIL_DEFAULT_HEIGHT, containerHeight - 180))
									: undefined;
							setDetailHeight(expandedListDetail);
						}}
					>
						<ChevronDown className="size-3.5" />
					</Button>
				</div>
			) : (
				<SubagentList
					active={active}
					finished={finished}
					selectedKey={loadingKey}
					selectedSessionId={inspectedChildId}
					onOpen={(entry) => void handleInspect(entry)}
				/>
			)}

			<SubagentSplitHandle
				label={t("tools.subagent.resizeDetail")}
				size={clampedHeight}
				min={minDetailHeight}
				max={maxDetailHeight}
				onResizingChange={setResizing}
				onReset={() => setDetailHeight(undefined)}
				onResize={(next) => {
					setDetailHeight(Math.round(Math.min(maxDetailHeight, Math.max(minDetailHeight, next))));
				}}
			/>

			<div style={{ height: clampedHeight }} className="flex min-h-0 shrink-0 flex-col border-t bg-background">
				<SubagentDetailPane
					session={inspectedSession}
					entry={inspectedEntry}
					loading={Boolean(loadingKey)}
					onExpand={() => {
						if (inspectedSession?.sessionPath) void openSubagentSession(inspectedSession.sessionPath);
					}}
					onClose={() => {
						setLoadingKey(undefined);
						if (ownerId) setSubagentDetail(ownerId, undefined);
					}}
				/>
			</div>
		</div>
	);
}

function PanelSteer({ session }: { session: SessionState }) {
	const canSteer = useCanSteerSubagent(session);
	return canSteer ? <SubagentSteer session={session} compact /> : null;
}
