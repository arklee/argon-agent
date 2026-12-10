import type {
	SessionState,
	SubagentRecord,
	TrajectoryFork,
	TrajectoryItem,
	TrajectoryMilestone,
	TrajectoryRecord,
	TrajectoryRequest,
	TrajectoryTurn,
} from "@argon/shared";
import {
	ArrowDown,
	Bell,
	Bookmark,
	Brain,
	ChevronDown,
	ChevronRight,
	CornerDownRight,
	GitFork,
	Layers,
	Loader2,
	MessageSquareText,
	Settings2,
	SquareTerminal,
	Wrench,
	X,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SubagentLabel, SubagentStatusIcon } from "@/components/subagents/SubagentRow";
import { formatNumber, formatTokens, relativeTime } from "@/lib/format";
import {
	branchSource,
	cacheHitPercent,
	inputTokens,
	modelChanged,
	plainPreview,
	rowId,
	shortDuration,
	shortModel,
	type TrajectorySource,
	timeToFirstToken,
	turnDuration,
	visibleRecords,
} from "@/lib/trajectory";
import { cn } from "@/lib/utils";
import { useSidePanel } from "@/stores/side-panel";
import { trajectoryBranchKey, useTrajectory } from "@/stores/trajectory";
import { useSwitchBranch } from "./actions";

export type TrajectoryLayout = "full" | "compact";

/** Indent per nesting level, and the deepest level that still indents (deeper ones only draw the guide). */
const INDENT = { full: 20, compact: 14 };
const MAX_INDENT_DEPTH = 3;

interface RowCtx {
	sessionId: string;
	source: TrajectorySource;
	layout: TrajectoryLayout;
	depth: number;
	/** Last turn of the shown branch while the session runs. */
	runningTurnId?: string;
	subagents: readonly SubagentRecord[];
	order: string[];
	select(rowId: string, entryIds: string[], opts?: { inspectorTab?: [string, string] }): void;
	openDetail(rowId: string): void;
}

const key = (source: TrajectorySource, id: string) => `${source}|${id}`;

/** Loads the shown branch and keeps it current: the running turn only while running, all of it once settled. */
function useTrajectoryRefresh(session: SessionState) {
	const load = useTrajectory((s) => s.load);
	const invalidateDetails = useTrajectory((s) => s.invalidateDetails);
	const running = session.status !== "idle";
	const leafRef = useRef<string | null | undefined>(undefined);
	const snapshotLeaf = useTrajectory((s) => s.snapshots[session.sessionId]?.leafId);

	// biome-ignore lint/correctness/useExhaustiveDependencies: Refresh when the item count or status changes.
	useEffect(() => {
		void load(session.sessionId, { tail: running });
	}, [load, session.sessionId, running, session.items.length]);

	// Another branch became active (jump, edit, switch): cached details and side branches no longer match.
	useEffect(() => {
		if (leafRef.current !== undefined && leafRef.current !== snapshotLeaf) invalidateDetails(session.sessionId);
		leafRef.current = snapshotLeaf;
	}, [snapshotLeaf, invalidateDetails, session.sessionId]);
}

export function TrajectoryList({ session, layout }: { session: SessionState; layout: TrajectoryLayout }) {
	const { t } = useTranslation();
	useTrajectoryRefresh(session);
	const snapshot = useTrajectory((s) => s.snapshots[session.sessionId]);
	const loading = useTrajectory((s) => s.loading[session.sessionId]);
	const selection = useTrajectory((s) => s.selection);
	const turnOpen = useTrajectory((s) => s.turnOpen[session.sessionId]);
	const display = useTrajectory((s) => s.display);
	const scrollRowRequest = useTrajectory((s) => s.scrollRowRequest);
	const chatTurn = useTrajectory((s) => (s.chatTurn?.sessionId === session.sessionId ? s.chatTurn.turnId : undefined));
	const open = useTrajectory((s) => s.open);
	const branches = useTrajectory((s) => s.branches);
	const scrollRef = useRef<HTMLDivElement>(null);
	const atBottomRef = useRef(true);
	const [atBottom, setAtBottom] = useState(true);
	const scrolledRef = useRef<string | undefined>(undefined);
	const running = session.status !== "idle";

	const lastTurn = snapshot?.items.findLast((item): item is TrajectoryTurn => item.type === "turn");
	const runningTurnId = running ? lastTurn?.id : undefined;

	const select = useCallback(
		(id: string, entryIds: string[], opts?: { inspectorTab?: [string, string] }) => {
			const store = useTrajectory.getState();
			const current = store.selection;
			const same = current?.sessionId === session.sessionId && current.rowId === id;
			if (opts?.inspectorTab) store.setInspectorTab(opts.inspectorTab[0], opts.inspectorTab[1]);
			if (layout === "compact") {
				// First click locates in the chat; a second click on the same row opens its page.
				if (same) {
					store.setCompactDetail(true);
					return;
				}
				store.select({ sessionId: session.sessionId, source: "main", rowId: id });
				if (entryIds.length > 0) store.requestScrollChat(session.sessionId, entryIds);
				return;
			}
			store.select({ sessionId: session.sessionId, source: "main", rowId: id });
			useSidePanel.getState().show("tree");
		},
		[layout, session.sessionId],
	);

	const order: string[] = [];
	const ctx: RowCtx = {
		sessionId: session.sessionId,
		source: "main",
		layout,
		depth: 0,
		runningTurnId,
		subagents: session.subagents ?? [],
		order,
		select,
		openDetail: (id) => {
			useTrajectory
				.getState()
				.select({ sessionId: session.sessionId, source: "main", rowId: id }, { openDetail: true });
		},
	};

	// Keep the visible row order for keyboard and prev / next navigation.
	const orderKey = order.join("\n");
	useEffect(() => {
		orderCache.set(session.sessionId, orderKey ? orderKey.split("\n") : []);
	}, [orderKey, session.sessionId]);

	// Open at the latest turn, once per session.
	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (!el || !snapshot || scrolledRef.current === session.sessionId) return;
		scrolledRef.current = session.sessionId;
		el.scrollTop = el.scrollHeight;
	}, [snapshot, session.sessionId]);

	// Follow new rows while the list sits at the bottom.
	useLayoutEffect(() => {
		const el = scrollRef.current;
		if (el && atBottomRef.current) el.scrollTop = el.scrollHeight;
	});

	useEffect(() => {
		if (!scrollRowRequest || scrollRowRequest.sessionId !== session.sessionId) return;
		requestAnimationFrame(() => {
			scrollRef.current
				?.querySelector(`[data-row="${CSS.escape(scrollRowRequest.rowId)}"]`)
				?.scrollIntoView({ block: "nearest" });
		});
	}, [scrollRowRequest, session.sessionId]);

	const onKeyDown = (event: React.KeyboardEvent) => {
		if (event.nativeEvent.isComposing) return;
		const rows = orderCache.get(session.sessionId) ?? [];
		const current = selection?.sessionId === session.sessionId ? key(selection.source, selection.rowId) : undefined;
		const index = current ? rows.indexOf(current) : -1;
		const move = (next: number) => {
			const target = rows[Math.max(0, Math.min(rows.length - 1, next))];
			if (!target) return;
			const [source, id] = splitKey(target);
			useTrajectory.getState().select({ sessionId: session.sessionId, source, rowId: id });
			useTrajectory.setState((s) => ({
				scrollRowRequest: { sessionId: session.sessionId, rowId: target, nonce: (s.scrollRowRequest?.nonce ?? 0) + 1 },
			}));
		};
		if (event.key === "ArrowDown") move(index + 1);
		else if (event.key === "ArrowUp") move(index < 0 ? rows.length - 1 : index - 1);
		else if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && selection?.rowId.startsWith("turn:")) {
			useTrajectory.getState().setTurnOpen(session.sessionId, selection.rowId.slice(5), event.key === "ArrowRight");
		} else if (event.key === "Enter" && selection && layout === "compact") {
			useTrajectory.getState().setCompactDetail(true);
		} else if (event.key === "Escape" && selection) {
			useTrajectory.getState().select(undefined);
		} else return;
		event.preventDefault();
	};

	if (!snapshot) {
		return (
			<div className="flex flex-1 items-center justify-center p-6 text-center text-sm text-muted-foreground">
				{loading ? <Loader2 className="size-4 animate-spin" /> : t("trajectory.empty")}
			</div>
		);
	}
	if (snapshot.items.length === 0 && !running) {
		return (
			<div className="flex flex-1 items-center justify-center p-6 text-center text-sm leading-relaxed text-muted-foreground">
				{t("trajectory.empty")}
			</div>
		);
	}

	const isTurnOpen = (turn: TrajectoryTurn) => turnOpen?.[turn.id] ?? turn.id === lastTurn?.id;

	return (
		<div className="relative flex min-h-0 flex-1 flex-col">
			<div
				ref={scrollRef}
				role="listbox"
				aria-label={t("trajectory.title")}
				tabIndex={0}
				onKeyDown={onKeyDown}
				onScroll={(event) => {
					const el = event.currentTarget;
					const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
					atBottomRef.current = bottom;
					if (bottom !== atBottom) setAtBottom(bottom);
				}}
				className={cn(
					"min-h-0 flex-1 overflow-y-auto py-1 text-[13px] outline-none",
					layout === "compact" && "text-xs",
				)}
			>
				{renderItems(snapshot.items, ctx, {
					isTurnOpen,
					selectedKey: selection?.sessionId === session.sessionId ? key(selection.source, selection.rowId) : undefined,
					display,
					chatTurn: layout === "compact" ? chatTurn : undefined,
					open,
					branches,
					running,
				})}
			</div>
			{running && !atBottom && (
				<button
					type="button"
					onClick={() => {
						const el = scrollRef.current;
						if (el) el.scrollTop = el.scrollHeight;
					}}
					className="absolute bottom-3 left-1/2 inline-flex -translate-x-1/2 items-center gap-1 rounded-full border bg-background px-3 py-1 text-xs shadow-sm hover:bg-muted"
				>
					<ArrowDown className="size-3.5" />
					{t("trajectory.jumpToLatest")}
				</button>
			)}
		</div>
	);
}

const orderCache = new Map<string, string[]>();

/** Visible rows of a session in order (`${source}|${rowId}`), as last rendered. */
export function trajectoryRowOrder(sessionId: string): string[] {
	return orderCache.get(sessionId) ?? [];
}

export function splitKey(value: string): [TrajectorySource, string] {
	const at = value.indexOf("|");
	return [value.slice(0, at) as TrajectorySource, value.slice(at + 1)];
}

interface RenderState {
	isTurnOpen(turn: TrajectoryTurn): boolean;
	selectedKey?: string;
	display: { thinking: boolean; results: boolean; system: boolean };
	chatTurn?: string;
	open: Record<string, true>;
	branches: Record<string, import("@argon/shared").TrajectorySnapshot>;
	running: boolean;
}

function renderItems(items: readonly TrajectoryItem[], ctx: RowCtx, state: RenderState): ReactNode {
	return items.map((item) =>
		item.type === "turn" ? (
			<TurnBlock key={`t:${item.id}`} turn={item} ctx={ctx} state={state} />
		) : (
			<MilestoneRow key={`m:${item.entryId}`} milestone={item} ctx={ctx} state={state} />
		),
	);
}

function indentStyle(ctx: RowCtx, extra = 0): React.CSSProperties {
	const level = Math.min(ctx.depth, MAX_INDENT_DEPTH);
	return { paddingLeft: 10 + level * INDENT[ctx.layout] + extra };
}

/** One clickable row. */
function Row({
	id,
	ctx,
	state,
	entryIds,
	className,
	style,
	children,
	inspectorTab,
}: {
	id: string;
	ctx: RowCtx;
	state: RenderState;
	entryIds: string[];
	className?: string;
	style?: React.CSSProperties;
	children: ReactNode;
	inspectorTab?: [string, string];
}) {
	const { t } = useTranslation();
	const k = key(ctx.source, id);
	ctx.order.push(k);
	const selected = state.selectedKey === k;
	return (
		<div
			role="option"
			tabIndex={-1}
			data-row={k}
			aria-selected={selected}
			onClick={() => {
				if (ctx.source === "main") ctx.select(id, entryIds, inspectorTab ? { inspectorTab } : undefined);
				else {
					const store = useTrajectory.getState();
					if (inspectorTab) store.setInspectorTab(inspectorTab[0], inspectorTab[1]);
					const same = store.selection?.rowId === id && store.selection.source === ctx.source;
					if (ctx.layout === "compact" && same) store.setCompactDetail(true);
					else store.select({ sessionId: ctx.sessionId, source: ctx.source, rowId: id });
					if (ctx.layout === "full") useSidePanel.getState().show("tree");
				}
			}}
			onKeyDown={() => {}}
			className={cn(
				"group/row relative flex min-w-0 cursor-default items-center gap-2 pr-2.5 whitespace-nowrap",
				ctx.layout === "full" ? "h-8" : "h-7",
				selected ? "bg-accent" : "hover:bg-muted/50",
				className,
			)}
			style={{ ...indentStyle(ctx), ...style }}
		>
			{children}
			{ctx.layout === "compact" && (
				<button
					type="button"
					aria-label={t("trajectory.openDetail")}
					title={t("trajectory.openDetail")}
					onClick={(event) => {
						event.stopPropagation();
						const store = useTrajectory.getState();
						store.select({ sessionId: ctx.sessionId, source: ctx.source, rowId: id }, { openDetail: true });
					}}
					className={cn(
						"absolute top-1/2 right-1.5 hidden -translate-y-1/2 rounded p-0.5 text-muted-foreground shadow-sm ring-1 ring-border hover:text-foreground group-hover/row:block",
						selected ? "bg-accent" : "bg-background",
					)}
				>
					<ChevronRight className="size-3.5" />
				</button>
			)}
		</div>
	);
}

function Num({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<span className={cn("ml-auto shrink-0 pl-2 text-xs tabular-nums text-muted-foreground", className)}>
			{children}
		</span>
	);
}

function LabelFlag({ label }: { label?: string }) {
	if (!label) return null;
	return (
		<span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-amber-700 dark:text-amber-300">
			<Bookmark className="size-3" />
			<span className="max-w-24 truncate">{label}</span>
		</span>
	);
}

/** "Subagent a, b finished" for a notice opener; falls back to the backend preview. */
function useNoticeTitle(turn: TrajectoryTurn, subagents: readonly SubagentRecord[]): string {
	const { t } = useTranslation();
	if (turn.opener.kind !== "notice") return "";
	const info = turn.opener.subagent;
	if (!info) return turn.opener.preview;
	const names = info.subagentIds
		.map((id) => subagents.find((s) => s.id === id))
		.map((record, i) => record?.handle ?? info.subagentIds[i])
		.join(", ");
	return info.event === "started"
		? t("trajectory.notice.started", { names })
		: t("trajectory.notice.finished", { names, count: info.subagentIds.length });
}

function TurnBlock({ turn, ctx, state }: { turn: TrajectoryTurn; ctx: RowCtx; state: RenderState }) {
	const { t } = useTranslation();
	const noticeTitle = useNoticeTitle(turn, ctx.subagents);
	const openKey = `bt:${ctx.source}:${turn.id}`;
	const open = ctx.source === "main" ? state.isTurnOpen(turn) : Boolean(state.open[`${ctx.sessionId}|${openKey}`]);
	const toggle = (event: React.MouseEvent) => {
		event.stopPropagation();
		if (ctx.source === "main") useTrajectory.getState().setTurnOpen(ctx.sessionId, turn.id, !open);
		else useTrajectory.getState().toggleOpen(ctx.sessionId, openKey);
	};
	const running = ctx.runningTurnId === turn.id && ctx.source === "main";
	const duration = turnDuration(turn);
	const tokens = inputTokens(turn.usage);
	const opener = turn.opener;
	const title =
		opener.kind === "user"
			? opener.preview || t("trajectory.imageOnly", { count: opener.imageCount ?? 0 })
			: opener.kind === "notice"
				? noticeTitle
				: t("trajectory.continuesEarlier");
	const meta = [
		duration !== undefined ? shortDuration(duration) : undefined,
		ctx.layout === "full" && turn.requestCount > 0 ? t("trajectory.requests", { count: turn.requestCount }) : undefined,
		ctx.layout === "full" && turn.toolCallCount > 0 ? t("trajectory.tools", { count: turn.toolCallCount }) : undefined,
		ctx.layout === "full" && tokens !== undefined ? `↑${formatTokens(tokens)}` : undefined,
	].filter(Boolean);
	const entryIds = opener.kind === "none" ? [] : [opener.entryId];
	const chevron = (
		<button
			type="button"
			aria-label={open ? t("trajectory.collapse") : t("trajectory.expand")}
			aria-expanded={open}
			onClick={toggle}
			className="-ml-1 shrink-0 rounded p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
		>
			{open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
		</button>
	);
	const status = running ? (
		<Loader2 className="size-3.5 shrink-0 animate-spin text-primary" />
	) : turn.errorCount > 0 ? (
		<span className="inline-flex shrink-0 items-center gap-0.5 text-xs text-destructive">
			<X className="size-3" />
			{formatNumber(turn.errorCount)}
		</span>
	) : null;
	const marker = state.chatTurn === turn.id && ctx.source === "main";
	const fork = opener.kind !== "none" ? opener.fork : undefined;

	return (
		<div className={cn(ctx.source === "main" && "border-border/60 border-t first:border-t-0", open && "pb-1.5")}>
			<div
				className={cn(
					"sticky top-0 z-10 bg-background",
					ctx.source !== "main" && "static bg-transparent",
					marker && "shadow-[inset_2px_0_0_var(--color-primary)]",
				)}
			>
				{ctx.layout === "full" ? (
					<Row id={rowId.turn(turn)} ctx={ctx} state={state} entryIds={entryIds} className="h-9 font-medium">
						{chevron}
						<span className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">#{turn.index}</span>
						{opener.kind === "notice" && <Bell className="size-3.5 shrink-0 text-muted-foreground" />}
						<span className={cn("min-w-0 truncate", opener.kind === "none" && "font-normal text-muted-foreground")}>
							{title}
						</span>
						{opener.kind !== "none" && <LabelFlag label={opener.label} />}
						{status}
						<Num>{running && meta.length === 0 ? t("trajectory.running") : meta.join(" · ")}</Num>
					</Row>
				) : (
					<Row id={rowId.turn(turn)} ctx={ctx} state={state} entryIds={entryIds} className="h-8 gap-1.5">
						{chevron}
						{opener.kind === "notice" && <Bell className="size-3.5 shrink-0 text-muted-foreground" />}
						<span
							title={t("trajectory.turn", { index: turn.index })}
							className={cn(
								"min-w-0 truncate font-medium",
								opener.kind === "none" && "font-normal text-muted-foreground",
							)}
						>
							{title}
						</span>
						{opener.kind !== "none" && <LabelFlag label={opener.label} />}
						{status}
						<Num>{duration !== undefined ? shortDuration(duration) : running ? t("trajectory.running") : ""}</Num>
					</Row>
				)}
			</div>
			{fork && <ForkRows fork={fork} ctx={ctx} state={state} />}
			{open && <TurnBody turn={turn} ctx={ctx} state={state} running={running} />}
		</div>
	);
}

function TurnBody({
	turn,
	ctx,
	state,
	running,
}: {
	turn: TrajectoryTurn;
	ctx: RowCtx;
	state: RenderState;
	running: boolean;
}) {
	const { t } = useTranslation();
	const inner = { ...ctx, depth: ctx.depth + 1 };
	let previous: TrajectoryRequest | undefined;
	let first = true;
	const rows: ReactNode[] = [];
	for (const child of turn.children) {
		if (child.type === "record") {
			if (child.record.kind === "system" && !state.display.system) continue;
			rows.push(<RecordRows key={child.record.id} record={child.record} ctx={inner} state={state} />);
			continue;
		}
		rows.push(
			<RequestBlock
				key={child.entryId}
				request={child}
				changedModel={modelChanged(previous, child)}
				first={first}
				ctx={inner}
				state={state}
			/>,
		);
		previous = child;
		first = false;
	}
	const last = turn.children.at(-1);
	const toolRunning = last?.type === "request" && last.records.some((r) => r.kind === "tool" && r.status === "running");
	const railLeft = (indentStyle(ctx).paddingLeft as number) + 4;
	return (
		<div className="relative">
			{rows}
			{running && !toolRunning && (
				<div className="flex h-6 items-center gap-2 text-[11px] text-muted-foreground" style={indentStyle(inner)}>
					<Loader2 className="size-3 animate-spin" />
					{t("trajectory.generating")}
				</div>
			)}
			<span aria-hidden className="pointer-events-none absolute inset-y-1 w-px bg-border" style={{ left: railLeft }} />
		</div>
	);
}

function RequestBlock({
	request,
	changedModel,
	first,
	ctx,
	state,
}: {
	request: TrajectoryRequest;
	changedModel: boolean;
	first: boolean;
	ctx: RowCtx;
	state: RenderState;
}) {
	const { t } = useTranslation();
	const ttft = timeToFirstToken(request);
	const tokens = inputTokens(request.usage);
	const cache = cacheHitPercent(request.usage);
	const full = ctx.layout === "full";
	const parts = [
		(full ? request.index === 1 || changedModel : changedModel) ? shortModel(request.model) : undefined,
		full && ttft !== undefined ? t("trajectory.ttft", { value: shortDuration(ttft) }) : undefined,
		full && request.durationMs !== undefined ? shortDuration(request.durationMs) : undefined,
		full && tokens !== undefined ? `↑${formatTokens(tokens)}` : undefined,
		full && request.usage?.output ? `↓${formatTokens(request.usage.output)}` : undefined,
		full && cache !== undefined && cache > 0 ? t("trajectory.cacheHit", { percent: cache }) : undefined,
	].filter(Boolean);
	const problem = request.isError || request.aborted || request.stopReason === "length";
	const problemText = request.aborted
		? t("trajectory.aborted")
		: request.stopReason === "length"
			? t("trajectory.lengthLimit")
			: request.errorPreview || t("trajectory.failed");
	const records = visibleRecords(request.records, state.display);
	// The compact list hides routine request rows; the records just continue. Requests that changed model,
	// failed or were cut off still get a row, since that is what a reader needs to notice.
	const showHeader = full || problem || parts.length > 0;
	const showChange = request.headerChange === "changed" || (full && request.headerChange);
	return (
		<div className={cn(!first && (full ? "mt-1" : "mt-1.5"))}>
			{showChange && (
				<Row
					id={`hdr:${request.entryId}`}
					ctx={ctx}
					state={state}
					entryIds={[request.entryId]}
					inspectorTab={["request", "context"]}
					className={cn(
						"h-6 text-xs",
						request.headerChange === "changed" ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground",
					)}
				>
					<Settings2 className="size-3.5 shrink-0" />
					<span className="truncate">
						{request.headerChange === "changed" ? t("trajectory.headerChanged") : t("trajectory.headerInitial")}
					</span>
				</Row>
			)}
			{showHeader && (
				<Row
					id={rowId.request(request)}
					ctx={ctx}
					state={state}
					entryIds={[request.entryId]}
					className={cn("h-6 gap-1.5 text-[11px]", problem ? "text-destructive" : "text-muted-foreground/80")}
				>
					{full && (
						<span className="shrink-0 font-medium tabular-nums">
							{t("trajectory.request", { index: request.index })}
						</span>
					)}
					<span className="min-w-0 truncate tabular-nums">
						{[...parts, ...(problem ? [problemText] : [])].join(" · ")}
					</span>
					<LabelFlag label={request.label} />
				</Row>
			)}
			{records.map((record) => (
				<RecordRows key={record.id} record={record} ctx={ctx} state={state} />
			))}
			{request.fork && <ForkRows fork={request.fork} ctx={ctx} state={state} />}
		</div>
	);
}

function RecordRows({ record, ctx, state }: { record: TrajectoryRecord; ctx: RowCtx; state: RenderState }) {
	const fork = record.kind === "tool" || record.kind === "system" || record.kind === "custom" ? record.fork : undefined;
	return (
		<>
			<RecordRow record={record} ctx={ctx} state={state} />
			{fork && <ForkRows fork={fork} ctx={ctx} state={state} />}
		</>
	);
}

function RecordRow({ record, ctx, state }: { record: TrajectoryRecord; ctx: RowCtx; state: RenderState }) {
	const { t } = useTranslation();
	const full = ctx.layout === "full";
	const id = rowId.record(record);
	switch (record.kind) {
		case "thinking":
			return (
				<Row id={id} ctx={ctx} state={state} entryIds={[record.entryId]}>
					<Brain className="size-3.5 shrink-0 text-muted-foreground/70" />
					<span className="min-w-0 truncate text-muted-foreground">
						{record.redacted ? t("trajectory.redacted") : plainPreview(record.preview) || t("trajectory.kind.thinking")}
					</span>
					{full && <Num className="text-muted-foreground/60">{t("trajectory.chars", { count: record.chars })}</Num>}
				</Row>
			);
		case "text":
			return (
				<Row id={id} ctx={ctx} state={state} entryIds={[record.entryId]}>
					<MessageSquareText className="size-3.5 shrink-0 text-foreground/70" />
					<span className="min-w-0 truncate">{plainPreview(record.preview)}</span>
				</Row>
			);
		case "system":
			return (
				<Row id={id} ctx={ctx} state={state} entryIds={[record.entryId]} className="text-muted-foreground">
					<Settings2 className="size-3.5 shrink-0" />
					<span className="min-w-0 truncate">{record.preview}</span>
				</Row>
			);
		case "custom":
			return (
				<Row id={id} ctx={ctx} state={state} entryIds={[record.entryId]}>
					{record.preview.startsWith("$ ") ? (
						<SquareTerminal className="size-3.5 shrink-0 text-muted-foreground" />
					) : (
						<Layers className="size-3.5 shrink-0 text-muted-foreground" />
					)}
					<span className="min-w-0 truncate font-mono text-xs">{record.preview}</span>
					<LabelFlag label={record.label} />
				</Row>
			);
		case "tool":
			return <ToolRow record={record} ctx={ctx} state={state} />;
	}
}

function ToolRow({
	record,
	ctx,
	state,
}: {
	record: Extract<TrajectoryRecord, { kind: "tool" }>;
	ctx: RowCtx;
	state: RenderState;
}) {
	const { t } = useTranslation();
	const full = ctx.layout === "full";
	const subagents = (record.subagentIds ?? [])
		.map((id) => ctx.subagents.find((s) => s.id === id))
		.filter((s): s is SubagentRecord => Boolean(s));
	const entryIds = [record.entryId, ...(record.resultEntryId ? [record.resultEntryId] : [])];
	const status =
		record.status === "running" ? (
			<Num>
				<Loader2 className="size-3.5 animate-spin text-primary" />
			</Num>
		) : record.status === "error" ? (
			<Num className="text-destructive">
				<span className="inline-flex items-center gap-0.5">
					<X className="size-3" />
					{!full && record.resultPreview ? (
						<span className="max-w-40 truncate">{record.resultPreview}</span>
					) : record.durationMs !== undefined ? (
						shortDuration(record.durationMs)
					) : null}
				</span>
			</Num>
		) : record.status === "unfinished" ? (
			<Num>{t("trajectory.status.unfinished")}</Num>
		) : (
			<Num className="text-muted-foreground/70">
				{record.durationMs !== undefined ? shortDuration(record.durationMs) : ""}
			</Num>
		);
	const showResult = full && state.display.results && record.resultPreview && record.status !== "running";
	return (
		<Row id={rowId.record(record)} ctx={ctx} state={state} entryIds={entryIds}>
			{subagents.length > 0 ? (
				<>
					<SubagentStatusIcon status={subagents[0]!.status} waitingApproval={subagents[0]!.waitingApproval} />
					{subagents.map((s) => (
						<SubagentLabel key={s.id} record={s} hideHandle={!full} />
					))}
					<span className="min-w-0 truncate text-muted-foreground">
						{subagents.map((s) => s.description).join(", ")}
					</span>
				</>
			) : (
				<>
					<Wrench className="size-3.5 shrink-0 text-muted-foreground/70" />
					<span className="shrink-0 font-medium">{record.name}</span>
					<span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground">{record.argsPreview}</span>
				</>
			)}
			{showResult && (
				<>
					<CornerDownRight className="size-3 shrink-0 text-muted-foreground/70" />
					<span
						className={cn(
							"min-w-0 max-w-[40%] shrink truncate text-xs",
							record.status === "error" ? "text-destructive" : "text-muted-foreground",
						)}
					>
						{record.resultPreview}
					</span>
				</>
			)}
			<LabelFlag label={record.label} />
			{status}
		</Row>
	);
}

function MilestoneRow({ milestone, ctx, state }: { milestone: TrajectoryMilestone; ctx: RowCtx; state: RenderState }) {
	const { t } = useTranslation();
	return (
		<>
			<Row
				id={rowId.milestone(milestone)}
				ctx={ctx}
				state={state}
				entryIds={[milestone.entryId]}
				className="gap-2 text-xs text-muted-foreground"
			>
				<span className="w-3 shrink-0 border-t" />
				<span className="shrink-0 font-medium">
					{milestone.type === "compaction" ? t("trajectory.kind.compaction") : t("trajectory.kind.branchSummary")}
				</span>
				{milestone.tokensBefore !== undefined && (
					<span className="shrink-0 tabular-nums">
						{t("trajectory.tokensBefore", { tokens: formatTokens(milestone.tokensBefore) })}
					</span>
				)}
				<LabelFlag label={milestone.label} />
				<span className="min-w-4 flex-1 border-t" />
			</Row>
			{milestone.fork && <ForkRows fork={milestone.fork} ctx={ctx} state={state} />}
		</>
	);
}

/** "N more branches here" under the entry that forks; opens the other branches indented, TUI style. */
function ForkRows({ fork, ctx, state }: { fork: TrajectoryFork; ctx: RowCtx; state: RenderState }) {
	const { t } = useTranslation();
	const openKey = `fork:${ctx.source}:${fork.atEntryId}`;
	const open = Boolean(state.open[`${ctx.sessionId}|${openKey}`]);
	const loadBranch = useTrajectory((s) => s.loadBranch);
	const switchBranch = useSwitchBranch(ctx.sessionId);

	useEffect(() => {
		if (!open) return;
		for (const branch of fork.branches) {
			const source = branchSource(fork, branch);
			if (!state.branches[trajectoryBranchKey(ctx.sessionId, source)])
				void loadBranch(ctx.sessionId, source, branch.leafId, fork.atEntryId);
		}
	}, [open, fork, ctx.sessionId, loadBranch, state.branches]);

	return (
		<>
			<button
				type="button"
				onClick={() => useTrajectory.getState().toggleOpen(ctx.sessionId, openKey)}
				aria-expanded={open}
				className="flex h-7 w-full items-center gap-1.5 text-left text-xs text-muted-foreground hover:bg-muted/60 hover:text-foreground"
				style={indentStyle(ctx, 2)}
			>
				<GitFork className="size-3.5 shrink-0" />
				{t("trajectory.fork.here", { count: fork.branches.length })}
				{open ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
			</button>
			{open && (
				<div
					className="relative"
					style={{ marginLeft: 16 + Math.min(ctx.depth, MAX_INDENT_DEPTH) * INDENT[ctx.layout] }}
				>
					{fork.branches.map((branch, i) => {
						const source = branchSource(fork, branch);
						const snapshot = state.branches[trajectoryBranchKey(ctx.sessionId, source)];
						const last = i === fork.branches.length - 1;
						const branchCtx: RowCtx = { ...ctx, source, depth: 0, runningTurnId: undefined };
						return (
							<div key={branch.leafId} className={cn("border-l", last && "border-l-transparent")}>
								<div className={cn(last && "border-l")} style={last ? { height: 14 } : undefined} />
								<div className={cn(last && "-mt-3.5")}>
									<Row
										id={rowId.branch(fork, branch)}
										ctx={{ ...branchCtx, source: ctx.source }}
										state={state}
										entryIds={[]}
										className="gap-1.5"
										style={{ paddingLeft: 0 }}
									>
										<span className="w-3 shrink-0 border-t" />
										<GitFork className="size-3.5 shrink-0 text-muted-foreground" />
										<span className="min-w-0 truncate">{branch.preview}</span>
										<LabelFlag label={branch.label} />
										<Num>
											{t("trajectory.fork.turns", { count: branch.turnCount })} · {relativeTime(branch.updatedAt)}
										</Num>
										<button
											type="button"
											disabled={!switchBranch.enabled}
											title={switchBranch.disabledReason ?? t("trajectory.fork.switch")}
											aria-label={t("trajectory.fork.switch")}
											onClick={(event) => {
												event.stopPropagation();
												void switchBranch.run(branch.leafId);
											}}
											className="shrink-0 rounded border px-1.5 py-0.5 text-[11px] text-foreground hover:bg-muted disabled:opacity-50"
										>
											{ctx.layout === "full" ? t("trajectory.fork.switch") : "⇄"}
										</button>
									</Row>
									<div className="opacity-80">
										{snapshot ? (
											renderItems(snapshot.items, { ...branchCtx, depth: 1 }, state)
										) : (
											<div className="flex h-7 items-center pl-6">
												<Loader2 className="size-3.5 animate-spin text-muted-foreground" />
											</div>
										)}
									</div>
								</div>
							</div>
						);
					})}
				</div>
			)}
		</>
	);
}
