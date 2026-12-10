import type {
	SessionState,
	TrajectoryContentBlock,
	TrajectoryItemDetail,
	TrajectoryRecord,
	TrajectoryRequest,
	TrajectoryTurn,
} from "@argon/shared";
import {
	ArrowLeft,
	Bookmark,
	ChevronDown,
	ChevronUp,
	Copy,
	GitBranchPlus,
	GitFork,
	Loader2,
	LocateFixed,
	MoreHorizontal,
	PencilLine,
	SquareArrowOutUpRight,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Markdown } from "@/components/Markdown";
import { CopyButton } from "@/components/MessageActions";
import { SubagentLabel, SubagentStatusIcon } from "@/components/subagents/SubagentRow";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { formatCurrency, formatDuration, formatTokens, relativeTime } from "@/lib/format";
import {
	cacheHitPercent,
	findElement,
	inputTokens,
	type TrajectoryElement,
	timeToFirstToken,
	turnDuration,
} from "@/lib/trajectory";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";
import { trajectoryBranchKey, trajectoryDetailKey, useTrajectory } from "@/stores/trajectory";
import { locateInChat, useEntryActions, useSwitchBranch } from "./actions";
import { RequestContext } from "./RequestContext";
import { splitKey, type TrajectoryLayout, trajectoryRowOrder } from "./TrajectoryList";
import { useEntryTrace } from "./trace";

type Tab = { id: string; label: string };

/** Content of a selected element: the backend's full text / blocks, fetched once per entry. */
function useDetail(sessionId: string, entryId: string | undefined, leafId: string | undefined) {
	const key = entryId ? trajectoryDetailKey(sessionId, entryId, leafId) : undefined;
	const detail = useTrajectory((s) => (key ? s.details[key] : undefined));
	const has = useTrajectory((s) => (key ? key in s.details : false));
	const loadDetail = useTrajectory((s) => s.loadDetail);
	useEffect(() => {
		if (entryId && !has) void loadDetail(sessionId, entryId, leafId);
	}, [entryId, has, leafId, loadDetail, sessionId]);
	return { detail: detail ?? undefined, loading: Boolean(entryId) && !has };
}

function useSelectedElement(session: SessionState): TrajectoryElement | undefined {
	const selection = useTrajectory((s) => s.selection);
	const items = useTrajectory((s) => {
		if (!selection || selection.sessionId !== session.sessionId) return undefined;
		return selection.source === "main"
			? s.snapshots[session.sessionId]?.items
			: s.branches[trajectoryBranchKey(session.sessionId, selection.source)]?.items;
	});
	return useMemo(() => {
		if (!selection || !items) return undefined;
		// The system-change row opens its request.
		const id = selection.rowId.startsWith("hdr:") ? `req:${selection.rowId.slice(4)}` : selection.rowId;
		return findElement(items, id);
	}, [items, selection]);
}

/** Which entry holds the element's content, and which entries locate it in the chat. */
function entriesOf(element: TrajectoryElement): { detailEntryId?: string; chatEntryIds: string[] } {
	switch (element.kind) {
		case "turn":
			return element.turn.opener.kind === "none"
				? { chatEntryIds: [] }
				: { detailEntryId: element.turn.opener.entryId, chatEntryIds: [element.turn.opener.entryId] };
		case "request":
			return { detailEntryId: element.request.entryId, chatEntryIds: [element.request.entryId] };
		case "record": {
			const record = element.record;
			const ids = [record.entryId, ...(record.kind === "tool" && record.resultEntryId ? [record.resultEntryId] : [])];
			return { detailEntryId: record.entryId, chatEntryIds: ids };
		}
		case "milestone":
			return { detailEntryId: element.milestone.entryId, chatEntryIds: [element.milestone.entryId] };
		case "branch":
			return { chatEntryIds: [] };
	}
}

/** Last entry of a turn (where "branch from here" continues). */
function turnTailEntry(turn: TrajectoryTurn): string | undefined {
	const last = turn.children.at(-1);
	if (!last) return turn.opener.kind === "none" ? undefined : turn.opener.entryId;
	return last.type === "record" ? last.record.entryId : requestTailEntry(last);
}

function requestTailEntry(request: TrajectoryRequest): string {
	for (let i = request.records.length - 1; i >= 0; i--) {
		const record = request.records[i]!;
		if (record.kind === "tool" && record.resultEntryId) return record.resultEntryId;
	}
	return request.entryId;
}

function tabKind(element: TrajectoryElement): string {
	return element.kind === "record" ? element.record.kind : element.kind;
}

export function TrajectoryInspector({ session, layout }: { session: SessionState; layout: TrajectoryLayout }) {
	const { t } = useTranslation();
	const element = useSelectedElement(session);
	const selection = useTrajectory((s) => s.selection);
	const inspectorTabs = useTrajectory((s) => s.inspectorTabs);
	const setInspectorTab = useTrajectory((s) => s.setInspectorTab);
	const snapshot = useTrajectory((s) => s.snapshots[session.sessionId]);
	const entries = element ? entriesOf(element) : { chatEntryIds: [] };
	// A side branch's rows read their content from that branch.
	const branchLeaf = useTrajectory((s) =>
		selection && selection.source !== "main"
			? (s.branches[trajectoryBranchKey(session.sessionId, selection.source)]?.leafId ?? undefined)
			: undefined,
	);
	const { detail, loading } = useDetail(session.sessionId, entries.detailEntryId, branchLeaf);
	const compact = layout === "compact";

	if (!element || !selection) {
		if (compact) return null;
		return <SessionOverview session={session} />;
	}

	const kind = tabKind(element);
	const tabs = tabsFor(element, t);
	const tab = tabs.find((x) => x.id === inspectorTabs[kind])?.id ?? tabs[0]?.id ?? "text";

	const move = (delta: number) => {
		const rows = trajectoryRowOrder(session.sessionId);
		const index = rows.indexOf(`${selection.source}|${selection.rowId}`);
		const target = rows[index + delta];
		if (!target) return;
		const [source, id] = splitKey(target);
		useTrajectory.getState().select({ sessionId: session.sessionId, source, rowId: id });
		useTrajectory.setState((s) => ({
			scrollRowRequest: { sessionId: session.sessionId, rowId: target, nonce: (s.scrollRowRequest?.nonce ?? 0) + 1 },
		}));
	};

	return (
		<aside
			aria-label={t("trajectory.inspector.title")}
			className="flex min-h-0 flex-1 select-text flex-col bg-background"
		>
			<div className="flex items-start gap-1.5 border-b px-2.5 py-2">
				{compact && (
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label={t("trajectory.backToList")}
						title={t("trajectory.backToList")}
						onClick={() => useTrajectory.getState().setCompactDetail(false)}
					>
						<ArrowLeft />
					</Button>
				)}
				<div className="min-w-0 flex-1 pt-0.5">
					<div className="truncate text-sm font-medium">{titleOf(element, session, t)}</div>
					<div className="truncate text-xs text-muted-foreground">{positionOf(element, t)}</div>
				</div>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={t("trajectory.previous")}
					title={t("trajectory.previous")}
					onClick={() => move(-1)}
				>
					<ChevronUp />
				</Button>
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label={t("trajectory.next")}
					title={t("trajectory.next")}
					onClick={() => move(1)}
				>
					<ChevronDown />
				</Button>
			</div>
			<ActionBar
				session={session}
				element={element}
				chatEntryIds={entries.chatEntryIds}
				detail={detail}
				compact={compact}
			/>
			{tabs.length > 1 && (
				<div role="tablist" className="flex shrink-0 gap-1 border-b px-2">
					{tabs.map((x) => (
						<button
							key={x.id}
							type="button"
							role="tab"
							aria-selected={x.id === tab}
							onClick={() => setInspectorTab(kind, x.id)}
							className={cn(
								"-mb-px border-b-2 px-2 py-1.5 text-xs transition-colors",
								x.id === tab
									? "border-foreground font-medium text-foreground"
									: "border-transparent text-muted-foreground hover:text-foreground",
							)}
						>
							{x.label}
						</button>
					))}
				</div>
			)}
			<div className="min-h-0 flex-1 overflow-y-auto p-3 text-[13px]">
				{loading && entries.detailEntryId ? (
					<Loader2 className="size-4 animate-spin text-muted-foreground" />
				) : (
					<Body session={session} element={element} tab={tab} detail={detail} snapshotRunning={snapshot?.running} />
				)}
			</div>
		</aside>
	);
}

function tabsFor(element: TrajectoryElement, t: (key: string) => string): Tab[] {
	const tab = (id: string) => ({ id, label: t(`trajectory.inspector.tab.${id}`) });
	switch (element.kind) {
		case "request":
			return [tab("overview"), tab("output"), tab("context")];
		case "record":
			if (element.record.kind === "tool") {
				const tabs = [tab("overview"), tab("args"), tab("result"), tab("schema")];
				if (element.record.nestedCallCount) tabs.push(tab("nested"));
				return tabs;
			}
			return [tab("text")];
		case "turn":
		case "milestone":
			return [tab("text")];
		case "branch":
			return [tab("overview")];
	}
}

function titleOf(element: TrajectoryElement, session: SessionState, t: (key: string, o?: object) => string): string {
	switch (element.kind) {
		case "turn": {
			const opener = element.turn.opener;
			if (opener.kind === "notice") return t("trajectory.kind.notice");
			if (opener.kind === "none") return t("trajectory.turn", { index: element.turn.index });
			return t("trajectory.kind.user");
		}
		case "request":
			return t("trajectory.request", { index: element.request.index });
		case "record": {
			const record = element.record;
			if (record.kind === "tool") {
				const sub = record.subagentIds
					?.map((id) => session.subagents?.find((s) => s.id === id)?.handle)
					.filter(Boolean);
				return sub?.length ? sub.join(", ") : record.name;
			}
			return t(`trajectory.kind.${record.kind}`);
		}
		case "milestone":
			return element.milestone.type === "compaction"
				? t("trajectory.kind.compaction")
				: t("trajectory.kind.branchSummary");
		case "branch":
			return t("trajectory.kind.branch");
	}
}

function positionOf(element: TrajectoryElement, t: (key: string, o?: object) => string): string {
	switch (element.kind) {
		case "turn":
			return t("trajectory.turn", { index: element.turn.index });
		case "request":
			return t("trajectory.turn", { index: element.turn.index });
		case "record":
			return element.request
				? t("trajectory.position.turnRequest", { turn: element.turn.index, request: element.request.index })
				: t("trajectory.turn", { index: element.turn.index });
		case "milestone":
			return new Date(element.milestone.timestamp).toLocaleString();
		case "branch":
			return t("trajectory.fork.turns", { count: element.branch.turnCount });
	}
}

function ActionBar({
	session,
	element,
	chatEntryIds,
	detail,
	compact,
}: {
	session: SessionState;
	element: TrajectoryElement;
	chatEntryIds: string[];
	detail?: TrajectoryItemDetail;
	compact: boolean;
}) {
	const { t } = useTranslation();
	const actions = useEntryActions(session.sessionId);
	const switchBranch = useSwitchBranch(session.sessionId);
	const openSubagentSession = useApp((s) => s.openSubagentSession);
	const [labeling, setLabeling] = useState(false);

	type Action = { id: string; label: string; icon: ReactNode; run: () => void; mutates?: boolean };
	const list: Action[] = [];
	const add = (a: Action) => list.push(a);
	const locate = () => locateInChat(session.sessionId, chatEntryIds);

	let labelEntry: string | undefined;
	let currentLabel: string | undefined;
	let copyText: string | undefined;

	if (element.kind === "branch") {
		add({
			id: "switch",
			label: t("trajectory.fork.switch"),
			icon: <GitFork />,
			run: () => void switchBranch.run(element.branch.leafId),
			mutates: true,
		});
	} else if (element.kind === "turn") {
		const opener = element.turn.opener;
		if (opener.kind === "user") {
			add({
				id: "edit",
				label: t("trajectory.actions.editAndBranch"),
				icon: <PencilLine />,
				run: () => void actions.editAndBranch(opener.entryId),
				mutates: true,
			});
		}
		if (chatEntryIds.length)
			add({ id: "locate", label: t("trajectory.actions.locate"), icon: <LocateFixed />, run: locate });
		const tail = turnTailEntry(element.turn);
		if (tail) {
			add({
				id: "branch",
				label: t("trajectory.actions.branchFromTurnEnd"),
				icon: <GitBranchPlus />,
				run: () => void actions.branchFrom(tail),
				mutates: true,
			});
			add({
				id: "clone",
				label: t("trajectory.actions.clone"),
				icon: <Copy />,
				run: () => void actions.clone(tail),
				mutates: true,
			});
		}
		if (opener.kind !== "none") {
			labelEntry = opener.entryId;
			currentLabel = opener.label;
		}
		copyText = detail?.text;
	} else if (element.kind === "request" || element.kind === "record") {
		const record = element.kind === "record" ? element.record : undefined;
		const subagentIds = record?.kind === "tool" ? (record.subagentIds ?? []) : [];
		const subagent = subagentIds.length === 1 ? session.subagents?.find((s) => s.id === subagentIds[0]) : undefined;
		if (subagent?.sessionPath) {
			const path = subagent.sessionPath;
			add({
				id: "subagent",
				label: t("trajectory.actions.openSubagent"),
				icon: <SquareArrowOutUpRight />,
				run: () => void openSubagentSession(path),
			});
		}
		if (chatEntryIds.length)
			add({ id: "locate", label: t("trajectory.actions.locate"), icon: <LocateFixed />, run: locate });
		const tail =
			record?.kind === "tool"
				? record.resultEntryId
				: element.kind === "request"
					? requestTailEntry(element.request)
					: undefined;
		if (tail) {
			add({
				id: "branch",
				label: t("trajectory.actions.branchFromHere"),
				icon: <GitBranchPlus />,
				run: () => void actions.branchFrom(tail),
				mutates: true,
			});
		}
		if (element.kind === "request") {
			labelEntry = element.request.entryId;
			currentLabel = element.request.label;
		} else if (record?.kind === "tool" && record.resultEntryId) {
			labelEntry = record.resultEntryId;
			currentLabel = record.label;
		}
	} else if (element.kind === "milestone") {
		if (chatEntryIds.length)
			add({ id: "locate", label: t("trajectory.actions.locate"), icon: <LocateFixed />, run: locate });
		labelEntry = element.milestone.entryId;
		currentLabel = element.milestone.label;
		copyText = detail?.text;
	}
	if (labelEntry) {
		add({
			id: "label",
			label: currentLabel ? t("trajectory.actions.editLabel") : t("trajectory.actions.addLabel"),
			icon: <Bookmark />,
			run: () => setLabeling(true),
			mutates: true,
		});
	}
	if (list.length === 0 && !copyText) return null;

	const disabled = (a: Action) => Boolean(a.mutates) && !actions.enabled;
	// The side panel shows only the main action; the rest go in a menu.
	const shown = compact ? list.slice(0, 1) : list;
	const rest = compact ? list.slice(1) : [];

	return (
		<div className="flex shrink-0 flex-wrap items-center gap-1 border-b px-2.5 py-1.5">
			{labeling && labelEntry ? (
				<LabelEditor
					initial={currentLabel ?? ""}
					onCancel={() => setLabeling(false)}
					onSave={(value) => {
						setLabeling(false);
						void actions.setLabel(labelEntry!, value);
					}}
				/>
			) : (
				<>
					{shown.map((a) => (
						<Button
							key={a.id}
							variant="outline"
							size="xs"
							disabled={disabled(a)}
							title={disabled(a) ? actions.disabledReason : a.label}
							onClick={a.run}
						>
							{a.icon}
							{a.label}
						</Button>
					))}
					{copyText && <CopyButton text={copyText} />}
					{rest.length > 0 && (
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button variant="ghost" size="icon-xs" aria-label={t("trajectory.more")} title={t("trajectory.more")}>
									<MoreHorizontal />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent align="start">
								{rest.map((a) => (
									<DropdownMenuItem key={a.id} disabled={disabled(a)} onSelect={a.run}>
										{a.icon}
										{a.label}
									</DropdownMenuItem>
								))}
							</DropdownMenuContent>
						</DropdownMenu>
					)}
				</>
			)}
		</div>
	);
}

function LabelEditor({
	initial,
	onSave,
	onCancel,
}: {
	initial: string;
	onSave: (value: string) => void;
	onCancel: () => void;
}) {
	const { t } = useTranslation();
	const [value, setValue] = useState(initial);
	return (
		<form
			className="flex w-full items-center gap-1"
			onSubmit={(event) => {
				event.preventDefault();
				onSave(value.trim());
			}}
		>
			<input
				autoFocus
				value={value}
				placeholder={t("trajectory.labelPlaceholder")}
				onChange={(event) => setValue(event.target.value)}
				onKeyDown={(event) => {
					if (event.key === "Escape" && !event.nativeEvent.isComposing) onCancel();
				}}
				className="h-6 min-w-0 flex-1 rounded border bg-transparent px-2 text-xs outline-none focus:border-ring"
			/>
			<Button type="submit" size="xs">
				{t("common.save")}
			</Button>
			<Button type="button" variant="ghost" size="xs" onClick={onCancel}>
				{t("common.cancel")}
			</Button>
		</form>
	);
}

function Facts({ rows }: { rows: [string, ReactNode | undefined][] }) {
	const shown = rows.filter(([, v]) => v !== undefined && v !== "");
	if (shown.length === 0) return null;
	return (
		<dl className="grid grid-cols-[minmax(5rem,auto)_1fr] gap-x-3 gap-y-1.5 text-xs">
			{shown.map(([label, value]) => (
				<div key={label} className="contents">
					<dt className="text-muted-foreground">{label}</dt>
					<dd className="min-w-0 break-words tabular-nums">{value}</dd>
				</div>
			))}
		</dl>
	);
}

function Pre({ text, tone }: { text: string; tone?: "error" }) {
	return (
		<div className="group/pre relative">
			<pre
				className={cn(
					"max-h-[60vh] overflow-auto whitespace-pre-wrap break-words rounded-md bg-muted/40 p-2.5 font-mono text-xs leading-relaxed",
					tone === "error" && "text-destructive",
				)}
			>
				{text}
			</pre>
			<CopyButton text={text} className="absolute top-1 right-1 opacity-0 group-hover/pre:opacity-100" />
		</div>
	);
}

function Empty({ children }: { children: ReactNode }) {
	return <p className="text-xs text-muted-foreground">{children}</p>;
}

function Body({
	session,
	element,
	tab,
	detail,
	snapshotRunning,
}: {
	session: SessionState;
	element: TrajectoryElement;
	tab: string;
	detail?: TrajectoryItemDetail;
	snapshotRunning?: boolean;
}) {
	const { t } = useTranslation();
	switch (element.kind) {
		case "turn":
			return <TurnBody session={session} turn={element.turn} detail={detail} />;
		case "request":
			return <RequestBody session={session} request={element.request} tab={tab} detail={detail} />;
		case "record": {
			const record = element.record;
			if (record.kind === "tool")
				return (
					<ToolBody
						session={session}
						record={record}
						request={element.request}
						tab={tab}
						block={blockAt(detail, record)}
						running={snapshotRunning}
					/>
				);
			if (record.kind === "thinking" || record.kind === "text") {
				const block = blockAt(detail, record);
				const text = block && block.type !== "tool" ? block.text : record.preview;
				if (record.kind === "thinking")
					return (
						<p className="whitespace-pre-wrap break-words text-xs italic leading-relaxed text-muted-foreground">
							{text}
						</p>
					);
				return <Markdown text={text} />;
			}
			return detail?.text ? <Pre text={detail.text} /> : <Empty>{record.preview}</Empty>;
		}
		case "milestone":
			return (
				<div className="space-y-3">
					<Facts
						rows={[
							[t("trajectory.facts.time"), new Date(element.milestone.timestamp).toLocaleString()],
							[
								t("trajectory.facts.tokensBefore"),
								element.milestone.tokensBefore !== undefined ? formatTokens(element.milestone.tokensBefore) : undefined,
							],
						]}
					/>
					{detail?.text ? <Markdown text={detail.text} /> : <Empty>{element.milestone.preview}</Empty>}
				</div>
			);
		case "branch":
			return (
				<div className="space-y-3">
					<Facts
						rows={[
							[t("trajectory.facts.firstMessage"), element.branch.preview],
							[t("trajectory.facts.turns"), String(element.branch.turnCount)],
							[t("trajectory.facts.updated"), relativeTime(element.branch.updatedAt)],
							[t("trajectory.facts.label"), element.branch.label],
						]}
					/>
				</div>
			);
	}
}

function blockAt(
	detail: TrajectoryItemDetail | undefined,
	record: TrajectoryRecord,
): TrajectoryContentBlock | undefined {
	if (!detail?.blocks || !("blockIndex" in record)) return undefined;
	return detail.blocks[record.blockIndex];
}

function TurnBody({
	session,
	turn,
	detail,
}: {
	session: SessionState;
	turn: TrajectoryTurn;
	detail?: TrajectoryItemDetail;
}) {
	const { t } = useTranslation();
	const duration = turnDuration(turn);
	const tokens = inputTokens(turn.usage);
	const opener = turn.opener;
	const subagents =
		opener.kind === "notice" && opener.subagent
			? opener.subagent.subagentIds
					.map((id) => session.subagents?.find((s) => s.id === id))
					.filter((s) => s !== undefined)
			: [];
	return (
		<div className="space-y-3">
			<Facts
				rows={[
					[t("trajectory.facts.time"), new Date(turn.startedAt).toLocaleString()],
					[t("trajectory.facts.duration"), duration !== undefined ? formatDuration(duration) : undefined],
					[t("trajectory.facts.requests"), String(turn.requestCount)],
					[t("trajectory.facts.tools"), String(turn.toolCallCount)],
					[t("trajectory.facts.input"), tokens !== undefined ? formatTokens(tokens) : undefined],
					[t("trajectory.facts.output"), turn.usage?.output ? formatTokens(turn.usage.output) : undefined],
					[t("trajectory.facts.cost"), turn.usage?.costTotal ? formatCurrency(turn.usage.costTotal) : undefined],
				]}
			/>
			{subagents.length > 0 && (
				<div className="space-y-1.5">
					{subagents.map((s) => (
						<div key={s.id} className="flex min-w-0 items-center gap-2 text-xs">
							<SubagentStatusIcon status={s.status} waitingApproval={s.waitingApproval} />
							<SubagentLabel record={s} />
							<span className="min-w-0 truncate text-muted-foreground">{s.description}</span>
						</div>
					))}
				</div>
			)}
			{opener.kind === "user" &&
				(detail?.text ? (
					<p className="whitespace-pre-wrap break-words leading-relaxed">{detail.text}</p>
				) : (
					<Empty>{opener.preview}</Empty>
				))}
			{opener.kind === "notice" && detail?.text && !subagents.length && <Pre text={detail.text} />}
		</div>
	);
}

function RequestBody({
	session,
	request,
	tab,
	detail,
}: {
	session: SessionState;
	request: TrajectoryRequest;
	tab: string;
	detail?: TrajectoryItemDetail;
}) {
	const { t } = useTranslation();
	if (tab === "context")
		return (
			<RequestContext
				sessionId={session.sessionId}
				request={request}
				fallbackContextWindow={session.contextUsage?.contextWindow}
			/>
		);
	if (tab === "output") {
		const blocks = detail?.blocks ?? [];
		if (blocks.length === 0) return <Empty>{t("trajectory.inspector.noOutput")}</Empty>;
		return (
			<div className="space-y-3">
				{blocks.map((block, i) =>
					block.type === "thinking" ? (
						// biome-ignore lint/suspicious/noArrayIndexKey: Blocks are fixed once written.
						<p key={i} className="whitespace-pre-wrap break-words text-xs italic leading-relaxed text-muted-foreground">
							{block.redacted ? t("trajectory.redacted") : block.text}
						</p>
					) : block.type === "text" ? (
						// biome-ignore lint/suspicious/noArrayIndexKey: Blocks are fixed once written.
						<Markdown key={i} text={block.text} />
					) : (
						<button
							// biome-ignore lint/suspicious/noArrayIndexKey: Blocks are fixed once written.
							key={i}
							type="button"
							onClick={() => {
								const store = useTrajectory.getState();
								const sel = store.selection;
								if (sel) store.select({ ...sel, rowId: `rec:${block.call.id}` });
							}}
							className="flex w-full min-w-0 items-center gap-2 rounded-md border px-2.5 py-1.5 text-left text-xs hover:bg-muted/50"
						>
							<span className="font-mono">{block.call.name}</span>
							<span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">
								{block.call.argsJson.replace(/\s+/g, " ")}
							</span>
							{block.durationMs !== undefined && (
								<span className="shrink-0 tabular-nums text-muted-foreground">{formatDuration(block.durationMs)}</span>
							)}
						</button>
					),
				)}
				{detail?.errorMessage && <Pre text={detail.errorMessage} tone="error" />}
			</div>
		);
	}
	const ttft = timeToFirstToken(request);
	const usage = request.usage;
	const cache = cacheHitPercent(usage);
	return (
		<div className="space-y-3">
			<Facts
				rows={[
					[t("trajectory.facts.model"), request.model],
					[t("trajectory.facts.stopReason"), request.stopReason],
					[t("trajectory.facts.started"), new Date(request.startedAt).toLocaleString()],
					[t("trajectory.facts.ttft"), ttft !== undefined ? formatDuration(ttft) : undefined],
					[
						t("trajectory.facts.generation"),
						request.generationMs !== undefined ? formatDuration(request.generationMs) : undefined,
					],
					[
						t("trajectory.facts.duration"),
						request.durationMs !== undefined ? formatDuration(request.durationMs) : undefined,
					],
					[t("trajectory.facts.input"), usage ? formatTokens(inputTokens(usage) ?? 0) : undefined],
					[t("trajectory.facts.output"), usage ? formatTokens(usage.output) : undefined],
					[
						t("trajectory.facts.cache"),
						usage && cache !== undefined
							? t("trajectory.facts.cacheValue", {
									percent: cache,
									read: formatTokens(usage.cacheRead),
									write: formatTokens(usage.cacheWrite),
								})
							: undefined,
					],
					[t("trajectory.facts.cost"), usage?.costTotal ? formatCurrency(usage.costTotal) : undefined],
				]}
			/>
			{(request.isError || request.aborted) && (detail?.errorMessage || request.errorPreview) && (
				<Pre text={detail?.errorMessage ?? request.errorPreview ?? ""} tone="error" />
			)}
		</div>
	);
}

function ToolBody({
	session,
	record,
	request,
	tab,
	block,
	running,
}: {
	session: SessionState;
	record: Extract<TrajectoryRecord, { kind: "tool" }>;
	request?: TrajectoryRequest;
	tab: string;
	block?: TrajectoryContentBlock;
	running?: boolean;
}) {
	const { t } = useTranslation();
	const tool = block?.type === "tool" ? block : undefined;
	if (tab === "args") {
		if (!tool) return <Empty>{record.argsPreview}</Empty>;
		return (
			<div className="space-y-2">
				{tool.call.argsError && <Pre text={tool.call.argsError} tone="error" />}
				<Pre text={tool.call.argsJson} />
			</div>
		);
	}
	if (tab === "result") {
		if (record.status === "running") return <Empty>{t("trajectory.status.running")}</Empty>;
		if (!tool?.resultText && !tool?.detailsJson)
			return (
				<Empty>
					{record.status === "unfinished" ? t("trajectory.inspector.noResult") : t("trajectory.inspector.emptyResult")}
				</Empty>
			);
		return (
			<div className="space-y-3">
				{tool.resultText && <Pre text={tool.resultText} tone={record.status === "error" ? "error" : undefined} />}
				{tool.imageCount ? <Empty>{t("trajectory.inspector.images", { count: tool.imageCount })}</Empty> : null}
				{tool.detailsJson && (
					<details className="text-xs">
						<summary className="cursor-pointer text-muted-foreground">{t("trajectory.inspector.details")}</summary>
						<div className="mt-2">
							<Pre text={tool.detailsJson} />
						</div>
					</details>
				)}
			</div>
		);
	}
	if (tab === "schema") return <ToolSchema session={session} name={record.name} requestEntryId={request?.entryId} />;
	if (tab === "nested") {
		const calls = tool?.nestedCalls ?? [];
		return (
			<div className="divide-y rounded-md border text-xs">
				{calls.map((call) => (
					<div key={call.id} className="flex min-w-0 items-center gap-2 px-2.5 py-1.5">
						<span className={cn("font-mono", call.status === "error" && "text-destructive")}>{call.name}</span>
						<span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">
							{call.error ?? call.argsJson?.replace(/\s+/g, " ") ?? ""}
						</span>
						{call.durationMs !== undefined && (
							<span className="shrink-0 tabular-nums text-muted-foreground">{formatDuration(call.durationMs)}</span>
						)}
					</div>
				))}
			</div>
		);
	}
	const statusText =
		record.status === "ok"
			? t("trajectory.status.ok")
			: record.status === "error"
				? t("trajectory.status.error")
				: record.status === "running" && running
					? t("trajectory.status.running")
					: t("trajectory.status.unfinished");
	return (
		<div className="space-y-3">
			<Facts
				rows={[
					[t("trajectory.facts.tool"), record.namespace ? `${record.namespace} · ${record.name}` : record.name],
					[
						t("trajectory.facts.status"),
						<span key="s" className={cn(record.status === "error" && "text-destructive")}>
							{statusText}
						</span>,
					],
					[t("trajectory.facts.started"), record.startedAt ? new Date(record.startedAt).toLocaleString() : undefined],
					[
						t("trajectory.facts.duration"),
						record.durationMs !== undefined ? formatDuration(record.durationMs) : undefined,
					],
					[t("trajectory.facts.nested"), record.nestedCallCount ? String(record.nestedCallCount) : undefined],
				]}
			/>
			<div className="space-y-1">
				<div className="text-xs text-muted-foreground">{t("trajectory.inspector.tab.args")}</div>
				<p className="break-words font-mono text-xs">{record.argsPreview}</p>
			</div>
			{record.resultPreview && (
				<div className="space-y-1">
					<div className="text-xs text-muted-foreground">{t("trajectory.inspector.tab.result")}</div>
					<p className={cn("break-words font-mono text-xs", record.status === "error" && "text-destructive")}>
						{record.resultPreview}
					</p>
				</div>
			)}
		</div>
	);
}

function ToolSchema({
	session,
	name,
	requestEntryId,
}: {
	session: SessionState;
	name: string;
	requestEntryId?: string;
}) {
	const { t } = useTranslation();
	const { trace, loading } = useEntryTrace(session.sessionId, requestEntryId);
	const available = useApp((s) => s.availableTools);
	if (loading) return <Loader2 className="size-4 animate-spin text-muted-foreground" />;
	const fromRequest = trace?.tools.find((tool) => tool.name === name);
	const registered = available.find((tool) => tool.name === name);
	const description = fromRequest?.description ?? registered?.description;
	const schema = fromRequest?.parametersJson ?? registered?.parametersJson;
	if (!description && !schema) return <Empty>{t("trajectory.inspector.noSchema")}</Empty>;
	return (
		<div className="space-y-3">
			{!fromRequest && <Empty>{t("trajectory.inspector.schemaFromRegistry")}</Empty>}
			{description && <p className="whitespace-pre-wrap break-words text-xs leading-relaxed">{description}</p>}
			{schema && <Pre text={schema} />}
		</div>
	);
}

/** No selection (main-area layout): what the whole branch cost. */
function SessionOverview({ session }: { session: SessionState }) {
	const { t } = useTranslation();
	const snapshot = useTrajectory((s) => s.snapshots[session.sessionId]);
	const totals = snapshot?.totals;
	return (
		<div className="flex min-h-0 flex-1 flex-col gap-4 p-4 text-[13px]">
			<div>
				<p className="font-medium">{t("trajectory.inspector.emptyTitle")}</p>
				<p className="mt-1 text-xs leading-relaxed text-muted-foreground">{t("trajectory.inspector.emptyBody")}</p>
			</div>
			{totals && (
				<Facts
					rows={[
						[t("trajectory.facts.turns"), String(totals.turns)],
						[t("trajectory.facts.requests"), String(totals.requests)],
						[t("trajectory.facts.tools"), String(totals.toolCalls)],
						[t("trajectory.facts.errors"), totals.errors ? String(totals.errors) : undefined],
						[t("trajectory.facts.activeTime"), totals.activeMs ? formatDuration(totals.activeMs) : undefined],
						[t("trajectory.facts.input"), totals.usage ? formatTokens(inputTokens(totals.usage) ?? 0) : undefined],
						[t("trajectory.facts.output"), totals.usage ? formatTokens(totals.usage.output) : undefined],
						[t("trajectory.facts.cost"), totals.usage?.costTotal ? formatCurrency(totals.usage.costTotal) : undefined],
						[t("trajectory.facts.branches"), snapshot.branchCount > 1 ? String(snapshot.branchCount) : undefined],
					]}
				/>
			)}
		</div>
	);
}
