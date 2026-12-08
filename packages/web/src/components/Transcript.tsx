import type { AssistantBlock, BranchPoint, FileDiff, SessionState, ToolCallState, TranscriptItem } from "@argon/shared";
import {
	ChevronLeft,
	ChevronRight,
	CircleAlert,
	CircleStop,
	Clock,
	FileSearch,
	GitFork,
	Info,
	Layers,
	Loader2,
	LocateFixed,
	Sparkles,
	StepForward,
	TerminalSquare,
} from "lucide-react";
import {
	memo,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useReducer,
	useRef,
	useState,
} from "react";
import { Trans, useTranslation } from "react-i18next";
import { type CacheSnapshot, Virtualizer, type VirtualizerHandle } from "virtua";
import { AnsiBlock } from "@/components/AnsiBlock";
import { FileTag } from "@/components/Attachments";
import { Collapse } from "@/components/Collapse";
import { DiffStat, DiffView, diffsStats } from "@/components/DiffView";
import { OpenFileButton, openFileInPanel } from "@/components/FileLink";
import { SessionImages } from "@/components/Images";
import { Markdown } from "@/components/Markdown";
import { assistantText, CopyButton, IconAction, MessageEditor, Pencil, RotateCcw } from "@/components/MessageActions";
import { RenderBoundary } from "@/components/RenderBoundary";
import { ThinkingBlock } from "@/components/ThinkingBlock";
import { ToolRun } from "@/components/ToolRun";
import { useCountLabels, useToolVerb } from "@/components/ToolSummary";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { type Activity, callKind, liveActivity, turnStartedAt } from "@/lib/activity";
import { extractLeadingFileRefs } from "@/lib/file-attachments";
import { basename, formatElapsed, formatNumber } from "@/lib/format";
import { useProcessFoldMode } from "@/lib/process-fold";
import { useScrollAnchor } from "@/lib/scroll-anchor";
import {
	defaultFold,
	type FoldState,
	flattenCalls,
	hasActiveTail,
	type ProcessSegment,
	summarize,
	type ToolCallBlock,
	type TranscriptRow,
	type Turn,
	transcriptRows,
	turnCalls,
	turnChanges,
	turnTiming,
} from "@/lib/turns";
import { cn } from "@/lib/utils";
import { getClient, useApp } from "@/stores/app";
import { useSidePanel } from "@/stores/side-panel";
import { findTreeNodeForEntry, useTreeView } from "@/stores/tree-view";
import { artifactFor, displayFor, type ToolCallRef } from "@/tools";

type Tools = SessionState["tools"];

/** Re-render every `ms` while `active`, for live timers. */
function useTicker(active: boolean, ms = 1000): number {
	const [now, tick] = useReducer(() => Date.now(), Date.now());
	useEffect(() => {
		if (!active) return;
		const id = window.setInterval(tick, ms);
		return () => window.clearInterval(id);
	}, [active, ms]);
	return now;
}

const NOTICE_ICON = {
	compaction: Layers,
	branchSummary: Layers,
	bash: TerminalSquare,
	custom: Info,
	error: Info,
	info: Info,
} as const;

function Notice({ item }: { item: Extract<TranscriptItem, { kind: "notice" }> }) {
	const { t } = useTranslation();
	// An extension's renderer drew it: shown open, the way pi's TUI shows it.
	const lines = item.lines?.length ? item.lines : undefined;
	const [open, setOpen] = useState(Boolean(lines));
	const Icon = NOTICE_ICON[item.variant];
	// Compaction titles are Argon's own; other notices carry text from pi or extensions.
	const compaction = item.variant === "compaction";
	const title = compaction ? t(item.remoteCheckpoint ? "chat.compactedRemote" : "chat.compacted") : item.title;
	const text = compaction && item.remoteCheckpoint ? t("chat.compactedRemoteDetail") : item.text;
	return (
		<div className="rounded-lg border border-dashed px-3 py-2 text-[0.93em] text-muted-foreground">
			<button type="button" className="flex w-full items-center gap-2 text-left" onClick={() => setOpen((o) => !o)}>
				<Icon className="size-3.5 shrink-0" />
				<span className="min-w-0 flex-1 truncate font-medium">{title}</span>
				{(lines || text) && <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")} />}
			</button>
			{lines ? (
				<Collapse open={open} className="pt-2">
					<AnsiBlock lines={lines} />
				</Collapse>
			) : (
				text && (
					<Collapse open={open} className="select-text pt-2 text-[0.93em] whitespace-pre-wrap">
						{text}
					</Collapse>
				)
			)}
		</div>
	);
}

function UserMessage({
	item,
	canEdit,
	branch,
}: {
	branch?: BranchPoint;
	item: Extract<TranscriptItem, { kind: "user" }>;
	canEdit: boolean;
}) {
	const { t } = useTranslation();
	const editMessage = useApp((s) => s.editMessage);
	const sessionId = useApp((s) => s.activeSessionId);
	const hasTree = useApp((s) => s.connection?.status === "connected") && getClient().hasCapability("sessions.tree");
	const switchBranch = useApp((s) => s.switchBranch);
	const forkMessage = useApp((s) => s.forkMessage);
	const [editing, setEditing] = useState(false);
	if (editing) {
		return (
			<div className="flex justify-end">
				<MessageEditor
					initial={item.text}
					onCancel={() => setEditing(false)}
					onSubmit={async (text) => {
						await editMessage(item.id, text);
						setEditing(false);
					}}
				/>
			</div>
		);
	}
	const { refs, body } = extractLeadingFileRefs(item.text);
	return (
		<div className="group flex flex-col items-end">
			{item.imageCount > 0 && sessionId && (
				<SessionImages
					sessionId={sessionId}
					itemId={item.id}
					count={item.imageCount}
					className="mb-1.5 max-w-[85%] justify-end"
				/>
			)}
			{refs.length > 0 && (
				<div className="mb-1.5 flex max-w-[85%] flex-wrap justify-end gap-1.5">
					{refs.map((ref, i) => (
						<FileTag
							// biome-ignore lint/suspicious/noArrayIndexKey: parsed header refs are positional and immutable per message
							key={`${ref.ref}-${i}`}
							name={ref.name}
							title={ref.ref}
							openTarget={ref.isDir ? undefined : ref.ref}
							isDir={ref.isDir}
						/>
					))}
				</div>
			)}
			{body && (
				<div className="max-w-[82%] select-text rounded-[20px] border border-border/40 bg-muted/80 px-4 py-2.5 leading-relaxed whitespace-pre-wrap wrap-break-word">
					{body}
				</div>
			)}
			<div className="mt-1 flex items-center gap-1">
				{branch && sessionId && (
					<div className="flex items-center text-xs tabular-nums text-muted-foreground">
						<IconAction
							title={t("chat.previousBranch")}
							icon={ChevronLeft}
							disabled={!canEdit || branch.index === 0}
							onClick={() => void switchBranch(sessionId, item.id, -1)}
						/>
						{branch.index + 1} / {branch.count}
						<IconAction
							title={t("chat.nextBranch")}
							icon={ChevronRight}
							disabled={!canEdit || branch.index + 1 >= branch.count}
							onClick={() => void switchBranch(sessionId, item.id, 1)}
						/>
					</div>
				)}
				<div className="flex gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
					<CopyButton text={item.text} />
					{sessionId && hasTree && item.id !== "sending" && (
						<IconAction
							title={t("chat.locateInTree")}
							icon={LocateFixed}
							onClick={() => void useTreeView.getState().locateEntry(sessionId, item.id)}
						/>
					)}
					{sessionId && (
						<IconAction title={t("chat.fork")} icon={GitFork} onClick={() => void forkMessage(sessionId, item.id)} />
					)}
					<IconAction
						title={canEdit ? t("chat.editAndResend") : t("chat.waitForTurn")}
						icon={Pencil}
						disabled={!canEdit}
						onClick={() => setEditing(true)}
					/>
				</div>
			</div>
		</div>
	);
}

function RequestFailure({
	message,
	retry,
	continueTurn,
}: {
	message?: string;
	retry?: () => void;
	continueTurn?: () => void;
}) {
	const { t } = useTranslation();
	const detail = <pre className="mt-1 font-mono fs-code whitespace-pre-wrap break-all">{message}</pre>;
	return (
		<div className="mt-2 space-y-2 select-text rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[0.93em]">
			<div className="flex items-center gap-2 font-medium">
				<CircleAlert className="size-4 text-destructive" />
				{t("chat.requestFailed")}
			</div>
			{message &&
				(message.length > 160 || message.split("\n").length > 2 ? (
					<details>
						<summary className="cursor-pointer">{t("chat.errorDetails")}</summary>
						{detail}
					</details>
				) : (
					detail
				))}
			{(continueTurn || retry) && (
				<div className="flex flex-wrap gap-2">
					{continueTurn && (
						<Button variant="outline" size="sm" title={t("chat.continueHint")} onClick={continueTurn}>
							<StepForward />
							{t("chat.continue")}
						</Button>
					)}
					{retry && (
						<Button variant={continueTurn ? "ghost" : "outline"} size="sm" onClick={retry}>
							<RotateCcw />
							{t("chat.regenerate")}
						</Button>
					)}
				</div>
			)}
		</div>
	);
}

// ---------------------------------------------------------------------------
// Turns
// ---------------------------------------------------------------------------

function groupCalls(group: readonly ProcessSegment[]): ToolCallBlock[] {
	return group.flatMap((segment) => (segment.type === "tools" ? segment.calls : []));
}

function toolCallBlocks(items: readonly TranscriptItem[]): Map<string, ToolCallBlock> {
	const blocks = new Map<string, ToolCallBlock>();
	for (const item of items) {
		if (item.kind !== "assistant") continue;
		for (const block of item.blocks) if (block.type === "toolCall") blocks.set(block.toolCallId, block);
	}
	return blocks;
}

/** Finished outputs of a process group's calls and their nested calls, in call order. */
function ArtifactsRow({ calls, tools }: { calls: readonly ToolCallBlock[]; tools: Tools }) {
	const children = new Map<string, ToolCallState[]>();
	for (const tool of Object.values(tools)) {
		if (!tool.parentToolCallId) continue;
		const list = children.get(tool.parentToolCallId);
		if (list) list.push(tool);
		else children.set(tool.parentToolCallId, [tool]);
	}
	const shown: ReactNode[] = [];
	const add = (call: ToolCallRef) => {
		const artifact = artifactFor(call, tools[call.toolCallId]);
		if (artifact) shown.push(<artifact.Artifact key={call.toolCallId} view={artifact.view} />);
		for (const child of children.get(call.toolCallId) ?? []) add(child);
	};
	for (const call of calls) add(call);
	return <div className="space-y-2">{shown}</div>;
}

/**
 * Disclosure pill above a folded (or user-expanded) process block. When folded while running ("collapsed"
 * mode), it shows the live activity and counts; once finished, it summarizes duration and tool counts, and
 * expands the full steps inline as normal body content when clicked.
 */
function TurnHeader({
	turn,
	group,
	first,
	live,
	open,
	tools,
	activity,
	startedAt,
	onToggle,
}: {
	turn: Turn;
	group: ProcessSegment[];
	first: boolean;
	live: boolean;
	open: boolean;
	tools: Tools;
	activity?: Activity;
	startedAt?: number;
	onToggle: () => void;
}) {
	const { t } = useTranslation();
	const countLabels = useCountLabels();
	const timing = turnTiming(turn);
	const calls = groupCalls(group);
	const labels = countLabels(summarize(flattenCalls(calls, tools)));
	const now = useTicker(live && open && startedAt !== undefined);
	const elapsed = live && open && startedAt !== undefined ? Math.max(0, now - startedAt) : undefined;
	const chevron = <ChevronRight className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />;

	if (live && !open && activity) {
		return (
			<button
				type="button"
				onClick={onToggle}
				aria-expanded={open}
				className="-mx-2 group/head inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg px-2 py-1 text-left text-[0.88em] text-muted-foreground transition-colors hover:bg-muted/55 hover:text-foreground"
			>
				{chevron}
				<LiveStatus activity={activity} startedAt={startedAt} tools={tools} />
			</button>
		);
	}

	let title: string | undefined;
	if (live) title = open || !labels.length ? t("chat.inProgress") : undefined;
	else if (calls.length === 0) title = t("chat.thought");
	else if (first && !turn.live)
		title = timing.endedAt
			? t("chat.workedFor", { duration: formatElapsed(timing.endedAt - timing.startedAt) })
			: t("chat.worked");

	const counts = !open && labels.length > 0 && (
		<span className={cn("min-w-0 truncate", title && "text-muted-foreground/75 group-hover/head:text-foreground")}>
			{title && "· "}
			{labels.join(" · ")}
		</span>
	);

	return (
		<button
			type="button"
			onClick={onToggle}
			aria-expanded={open}
			className="-mx-2 group/head inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg px-2 py-1 text-left text-[0.88em] text-muted-foreground transition-colors hover:bg-muted/55 hover:text-foreground"
		>
			{chevron}
			{title && <span className="shrink-0 font-medium">{title}</span>}
			{elapsed !== undefined && elapsed >= 2000 && (
				<span className="shrink-0 tabular-nums text-muted-foreground/75">· {formatElapsed(elapsed)}</span>
			)}
			{counts}
			{open && (
				<span className="shrink-0 text-muted-foreground/75 group-hover/head:text-foreground">
					{title ? `· ${t("chat.hideSteps")}` : t("chat.hideSteps")}
				</span>
			)}
		</button>
	);
}

/** One line of the turn's status at the active bottom frontier of the transcript. */
const STATUS_LINE = "flex max-w-full min-w-0 items-center gap-2 py-0.5 text-[0.88em] text-muted-foreground";

function callTargetHint(call: ToolCallBlock, tools?: Tools): string {
	const state = tools?.[call.toolCallId];
	const display = displayFor(call.name, state?.args ?? call.args, call.display ?? state?.display, call.argsText);
	if (display.kind === "file_read" && display.path) return basename(display.path);
	if (display.kind === "file_change" && display.files.length > 0) {
		const first = basename(display.files[0]!.path);
		return display.files.length > 1 ? `${first} +${display.files.length - 1}` : first;
	}
	if (display.kind === "shell" && display.command) return (display.command.split(/\r\n?|\n/, 1)[0] ?? "").trim();
	if (display.kind === "search") return display.pattern || display.path || "";
	return display.summary ?? "";
}

/**
 * Live activity indicator: sits at the bottom of the transcript while waiting/thinking between steps, or
 * inside a folded `TurnHeader` when the user chose "Always folded".
 */
function LiveStatus({
	activity,
	startedAt,
	tools,
}: {
	activity: Activity;
	startedAt: number | undefined;
	tools?: Tools;
}) {
	const { t } = useTranslation();
	const verb = useToolVerb();
	const now = useTicker(startedAt !== undefined);
	let primary: string;
	let secondary: string | undefined;
	let useSpinner = false;

	switch (activity.kind) {
		case "compacting":
			primary = t("chat.compacting");
			useSpinner = true;
			break;
		case "waiting":
			primary = activity.message ?? t("chat.working");
			break;
		case "thinking":
			primary = t("chat.thinkingInProgress");
			secondary = activity.title;
			break;
		case "preparing":
		case "tool": {
			useSpinner = true;
			const state = tools?.[activity.call.toolCallId];
			const display = displayFor(
				activity.call.name,
				state?.args ?? activity.call.args,
				activity.call.display ?? state?.display,
				activity.call.argsText,
			);
			const kind = callKind(activity.call, activity.kind === "tool");
			// Specific command classifications ("Running tests…", "Building…") take precedence when matched;
			// otherwise show the state-aware verb + concrete target (e.g. "Editing Transcript.tsx").
			if (kind && !["shell", "file_read", "file_change", "search", "script"].includes(kind)) {
				primary = t(`chat.activity.${kind}`);
			} else {
				primary = verb(display, activity.call.name, true);
				secondary = callTargetHint(activity.call, tools) || undefined;
			}
			break;
		}
	}
	const elapsed = startedAt !== undefined ? Math.max(0, now - startedAt) : undefined;
	return (
		<>
			{useSpinner ? (
				<Loader2 className="size-3.5 shrink-0 animate-spin" />
			) : (
				<Sparkles className="size-3.5 shrink-0 animate-pulse text-muted-foreground/80" />
			)}
			<span role="status" className="flex min-w-0 items-center gap-1.5 truncate">
				<span className="argon-shimmer shrink-0">{primary}</span>
				{secondary && <span className="min-w-0 truncate font-mono fs-code text-muted-foreground/75">{secondary}</span>}
			</span>
			{elapsed !== undefined && elapsed >= 2000 && (
				<span className="shrink-0 tabular-nums text-muted-foreground/70">{formatElapsed(elapsed)}</span>
			)}
		</>
	);
}

function Segment({
	segment,
	tools,
	pendingApprovals,
}: {
	segment: ProcessSegment;
	tools: Tools;
	pendingApprovals: ReadonlySet<string>;
}) {
	switch (segment.type) {
		case "text":
			// Intermediate commentary renders with the exact same typography and contrast as the final answer.
			return <Markdown text={segment.text} streaming={segment.streaming} />;
		case "thinking":
			return <ThinkingBlock text={segment.text} streaming={segment.streaming} />;
		case "tools":
			return <ToolRun steps={segment.steps} tools={tools} pendingApprovals={pendingApprovals} />;
	}
}

const SegmentRow = memo(
	Segment,
	(prev, next) =>
		prev.pendingApprovals === next.pendingApprovals &&
		sameSegment(prev.segment, next.segment) &&
		sameTools(prev.tools, next.tools),
);

function sameSegment(a: ProcessSegment, b: ProcessSegment): boolean {
	if (a.type === "tools" && b.type === "tools")
		return (
			a.steps.length === b.steps.length &&
			a.steps.every((step, i) => {
				const other = b.steps[i];
				if (step.type === "call") return other?.type === "call" && other.call === step.call;
				return other?.type === "thinking" && other.text === step.text && other.streaming === step.streaming;
			})
		);
	if (a.type === "tools" || b.type === "tools") return false;
	return a.type === b.type && a.text === b.text && a.streaming === b.streaming;
}

/** Space above a process segment, by what it follows ("header": the fold's own line). */
function segmentSpacing(segment: ProcessSegment, previous: ProcessSegment | "header" | undefined): string {
	if (previous === undefined) return "";
	if (previous === "header") return "pt-2";
	if (segment.type === "text" || previous.type === "text") return "pt-3";
	if (segment.type === "thinking" || previous.type === "thinking") return "pt-1.5";
	return "pt-1";
}

/** The segments under an open fold, in one row with its header. */
function ProcessBody({
	segments,
	rowTools,
	pendingApprovals,
}: {
	segments: ProcessSegment[];
	rowTools: (calls: readonly ToolCallBlock[]) => Tools;
	pendingApprovals: ReadonlySet<string>;
}) {
	return segments.map((segment, i) => (
		<div key={segment.key} className={segmentSpacing(segment, i === 0 ? "header" : segments[i - 1])}>
			<SegmentRow
				segment={segment}
				tools={segment.type === "tools" ? rowTools(segment.calls) : {}}
				pendingApprovals={pendingApprovals}
			/>
		</div>
	));
}

/** The row's tools (its calls and their nested calls) are unchanged. */
function sameTools(a: Tools, b: Tools): boolean {
	const keys = Object.keys(b);
	return keys.length === Object.keys(a).length && keys.every((key) => a[key] === b[key]);
}

/** Files changed in the turn, each opening its combined diff. */
function ChangesButton({ changes }: { changes: FileDiff[] }) {
	const { t } = useTranslation();
	const [file, setFile] = useState<string>();
	const [open, setOpen] = useState(false);
	const shown = changes.find((change) => change.path === file);
	const openFile = (change: FileDiff) => {
		setOpen(false);
		setFile(undefined);
		openFileInPanel(change.path, { diffs: [change] });
	};
	return (
		<Popover
			open={open}
			onOpenChange={(next) => {
				setOpen(next);
				if (!next) setFile(undefined);
			}}
		>
			<PopoverTrigger className="flex items-center gap-1.5 rounded-md px-1 hover:bg-muted hover:text-foreground">
				{t("chat.filesChanged", { count: changes.length })}
				<DiffStat diffs={changes} />
				<ChevronRight className="size-3" />
			</PopoverTrigger>
			<PopoverContent align="end" className="w-[min(36rem,90vw)] p-1.5">
				{shown ? (
					<div className="space-y-1.5">
						<div className="flex items-center gap-1">
							<button
								type="button"
								onClick={() => setFile(undefined)}
								className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1.5 py-1 text-left text-sm hover:bg-muted"
							>
								<ChevronLeft className="size-3.5" />
								<span className="min-w-0 flex-1 truncate font-mono fs-code" title={shown.path}>
									{shown.path}
								</span>
								<DiffStat diffs={[shown]} />
							</button>
							<Button variant="ghost" size="xs" onClick={() => openFile(shown)}>
								<FileSearch />
								{t("files.open")}
							</Button>
						</div>
						<DiffView diff={shown.diff} className="max-h-96" />
					</div>
				) : (
					<ul className="max-h-80 overflow-auto">
						{changes.map((change) => (
							<li key={change.path} className="group/change flex items-center">
								<button
									type="button"
									onClick={() => setFile(change.path)}
									className="flex w-full min-w-0 items-center gap-2 rounded px-1.5 py-1 text-left text-sm hover:bg-muted"
									title={change.path}
								>
									<span className="shrink-0 font-mono fs-code">{basename(change.path)}</span>
									<span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">{change.path}</span>
									<DiffStat diffs={[change]} />
								</button>
								<OpenFileButton
									target={change.path}
									diffs={[change]}
									onOpen={() => {
										setOpen(false);
										setFile(undefined);
									}}
									className="opacity-0 group-hover/change:opacity-100 focus-visible:opacity-100"
								/>
							</li>
						))}
					</ul>
				)}
			</PopoverContent>
		</Popover>
	);
}

/** Time, output speed and file changes of a finished turn. */
function TurnMeta({ turn, tools }: { turn: Turn; tools: Tools }) {
	const { t } = useTranslation();
	const timing = turnTiming(turn);
	const changes = useMemo(() => turnChanges(turn, tools), [turn, tools]);
	const last = turn.items.at(-1);
	const parts: React.ReactNode[] = [];
	if (timing.endedAt)
		parts.push(
			<span key="time" className="flex items-center gap-1">
				<Clock className="size-3" />
				{formatElapsed(timing.endedAt - timing.startedAt)}
			</span>,
		);
	if (timing.tokensPerSecond)
		parts.push(
			<span key="speed">
				{t("chat.tokensPerSecond", {
					value: formatNumber(timing.tokensPerSecond, { maximumFractionDigits: timing.tokensPerSecond < 10 ? 1 : 0 }),
				})}
			</span>,
		);
	if (changes.length && diffsStats(changes).added + diffsStats(changes).removed > 0)
		parts.push(<ChangesButton key="changes" changes={changes} />);
	if (!parts.length) return null;
	return (
		<div
			className="ml-auto flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground [&>*+*]:before:mr-1.5 [&>*+*]:before:opacity-50 [&>*+*]:before:content-['·']"
			title={last?.model ? [last.provider, last.model].filter(Boolean).join(" / ") : undefined}
		>
			{parts}
		</div>
	);
}

function TurnAnswer({
	turn,
	tools,
	regenerate,
	retry,
	continueTurn,
	isLast,
}: {
	turn: Turn;
	tools: Tools;
	regenerate?: () => void;
	retry?: () => void;
	/** Resume this turn after a failed or stopped request; set only on the last answer while idle. */
	continueTurn?: () => void;
	isLast: boolean;
}) {
	const { t } = useTranslation();
	const sessionId = useApp((s) => s.activeSessionId);
	const hasTree = useApp((s) => s.connection?.status === "connected") && getClient().hasCapability("sessions.tree");
	const last = turn.items.at(-1);
	if (!last) return null;
	const answerBlocks: AssistantBlock[] = turn.answer?.blocks ?? [];
	const failed = last.stopReason !== "aborted" && (last.errorMessage || last.stopReason === "error");
	const text = assistantText(answerBlocks);
	const settled = !turn.live;
	const canLocate = Boolean(sessionId && hasTree && last.id);
	const actions = settled && (text.trim() !== "" || (regenerate && !failed) || canLocate);
	return (
		<div className="group">
			{answerBlocks.map((block, index) =>
				block.type === "text" && block.text ? (
					<Markdown
						// biome-ignore lint/suspicious/noArrayIndexKey: content index is the stable identity
						key={index}
						text={block.text}
						streaming={last.streaming && index === answerBlocks.length - 1}
					/>
				) : null,
			)}
			{failed && (
				<RequestFailure message={last.errorMessage} retry={retry} continueTurn={settled ? continueTurn : undefined} />
			)}
			{last.stopReason === "aborted" && (
				<div className="mt-1 flex items-center gap-1.5">
					<span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-1 text-xs text-muted-foreground">
						<CircleStop className="size-3" />
						{t("chat.stopped")}
					</span>
					{settled && continueTurn && (
						<Button variant="ghost" size="xs" title={t("chat.continueHint")} onClick={continueTurn}>
							<StepForward />
							{t("chat.continue")}
						</Button>
					)}
				</div>
			)}
			{settled && (
				<div className="mt-1 flex min-h-7 items-center gap-0.5">
					{actions && (
						<div
							className={cn(
								"flex gap-0.5 transition-opacity",
								!isLast && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
							)}
						>
							{text.trim() !== "" && <CopyButton text={text} />}
							{canLocate && sessionId && (
								<IconAction
									title={t("chat.locateInTree")}
									icon={LocateFixed}
									onClick={() => void useTreeView.getState().locateEntry(sessionId, last.id)}
								/>
							)}
							{regenerate && !failed && (
								<IconAction title={t("chat.regenerate")} icon={RotateCcw} onClick={regenerate} />
							)}
						</div>
					)}
					<TurnMeta turn={turn} tools={tools} />
				</div>
			)}
		</div>
	);
}

function sameAnswer(a: Turn, b: Turn): boolean {
	return a.live === b.live && a.items.length === b.items.length && a.items.every((item, i) => item === b.items[i]);
}

const AnswerRow = memo(
	TurnAnswer,
	(prev, next) =>
		prev.isLast === next.isLast &&
		prev.regenerate === next.regenerate &&
		prev.retry === next.retry &&
		prev.continueTurn === next.continueTurn &&
		sameAnswer(prev.turn, next.turn) &&
		sameTools(prev.tools, next.tools),
);

const ItemRow = memo(function ItemRow({
	item,
	idle,
	branch,
}: {
	item: TranscriptItem;
	idle: boolean;
	branch?: BranchPoint;
}) {
	if (item.kind === "user") return <UserMessage item={item} canEdit={idle} branch={branch} />;
	if (item.kind === "notice") return <Notice item={item} />;
	return null;
});

function rowEntryId(rows: readonly TranscriptRow[], index: number): string | undefined {
	for (let i = Math.min(index, rows.length - 1); i >= 0; i -= 1) {
		const row = rows[i];
		if (!row) continue;
		if (row.kind === "item") {
			if (row.item.id !== "sending") return row.item.id;
			continue;
		}
		if (row.kind === "turnHeader" || row.kind === "answer") {
			return row.turn.items[0]?.id;
		}
	}
	return undefined;
}

function rowSpacingClass(row: TranscriptRow | undefined, previous: TranscriptRow | undefined, index: number): string {
	if (index === 0) {
		const notice = row?.kind === "item" && row.item.kind === "notice";
		return notice ? "pt-9" : "pt-10";
	}
	if (!row) {
		return previous && previous.kind !== "item" ? "pt-2.5" : "pt-4";
	}
	const notice = row.kind === "item" && row.item.kind === "notice";
	if (row.kind === "item" || !previous || previous.kind === "item") {
		const consecutiveNotice = notice && previous?.kind === "item" && previous.item.kind === "notice";
		return consecutiveNotice ? "pt-3" : "pt-7";
	}
	// Both `previous` and `row` belong to the same assistant turn.
	if (row.kind === "turnHeader") return previous.kind === "segment" ? "pt-2.5" : "pt-1.5";
	if (row.kind === "answer") {
		if (previous.kind === "turnHeader") return previous.open ? "pt-3" : "pt-2";
		if (previous.kind === "segment" && previous.segment.type === "thinking") return "pt-2";
		return "pt-3";
	}
	if (row.kind === "artifacts") return "pt-3";
	// `row.kind === "segment"`
	if (previous.kind === "turnHeader") return "pt-2";
	if (row.segment.type === "text" || (previous.kind === "segment" && previous.segment.type === "text")) return "pt-3";
	if (row.segment.type === "thinking" || (previous.kind === "segment" && previous.segment.type === "thinking"))
		return "pt-1.5";
	return "pt-1";
}

// ---------------------------------------------------------------------------
// Transcript
// ---------------------------------------------------------------------------

const rowCaches = new Map<string, CacheSnapshot>();
/** The user's open/closed choice per turn, by session; kept while switching sessions. */
const turnOpenState = new Map<string, Map<string, boolean>>();

export function Transcript({ session, compact = false }: { session: SessionState; compact?: boolean }) {
	const { t } = useTranslation();
	const editMessage = useApp((s) => s.editMessage);
	const nestedByParent = useMemo(() => {
		const byParent = new Map<string, ToolCallState[]>();
		for (const tool of Object.values(session.tools)) {
			if (!tool.parentToolCallId) continue;
			const list = byParent.get(tool.parentToolCallId);
			if (list) list.push(tool);
			else byParent.set(tool.parentToolCallId, [tool]);
		}
		return byParent;
	}, [session.tools]);
	const branches = useMemo(() => {
		const points = new Map<string, BranchPoint>();
		if (session.userBranches?.length) {
			let ordinal = 0;
			for (const item of session.items) {
				if (item.kind !== "user") continue;
				const point = session.userBranches[ordinal++];
				if (point) points.set(item.id, point);
			}
		}
		return points;
	}, [session.items, session.userBranches]);
	// The prompt just sent, until its real message arrives (it ends the previous turn at once, too).
	const sending = useApp((s) => s.sendingPrompt);
	const sendingItem = useMemo((): TranscriptItem | undefined => {
		if (sending?.sessionId !== session.sessionId) return undefined;
		const users = session.items.reduce((n, item) => n + Number(item.kind === "user"), 0);
		if (users !== sending.userCount) return undefined;
		return { kind: "user", id: "sending", text: sending.text, imageCount: 0, timestamp: Date.now() };
	}, [sending, session.sessionId, session.items]);
	const items = useMemo(
		() => (sendingItem ? [...session.items, sendingItem] : session.items),
		[session.items, sendingItem],
	);
	const pendingApprovals = useMemo(
		() => new Set(session.pendingInteractions.flatMap((i) => (i.kind === "tool_approval" ? [i.toolCallId] : []))),
		[session.pendingInteractions],
	);
	// Manual compaction runs while idle, so it gets the indicator too.
	const idle = session.status === "idle" && !session.compacting;
	const running = session.status === "running";

	const [openVersion, bumpOpen] = useReducer((n: number) => n + 1, 0);
	const foldMode = useProcessFoldMode();
	const openChoices = useMemo(() => {
		let map = turnOpenState.get(session.sessionId);
		if (!map) {
			map = new Map();
			turnOpenState.set(session.sessionId, map);
		}
		return map;
	}, [session.sessionId]);
	// Top-level calls with a standalone artifact (theirs or a nested call's). Rows depend on this stable key
	// rather than on `session.tools`, so streaming tool output does not rebuild them.
	const artifactKey = useMemo(() => {
		const roots = new Set<string>();
		let blocks: Map<string, ToolCallBlock> | undefined;
		for (const tool of Object.values(session.tools)) {
			if (tool.status !== "done" || !tool.imageCount) continue;
			let call: ToolCallRef | undefined = tool;
			if (!tool.parentToolCallId) {
				blocks ??= toolCallBlocks(session.items);
				call = blocks.get(tool.toolCallId);
			}
			if (!call || !artifactFor(call, tool)) continue;
			let root = tool;
			while (root.parentToolCallId) {
				const parent = session.tools[root.parentToolCallId];
				if (!parent) break;
				root = parent;
			}
			roots.add(root.parentToolCallId ?? root.toolCallId);
		}
		return [...roots].sort().join("\n");
	}, [session.tools, session.items]);
	const artifactRoots = useMemo(() => new Set(artifactKey ? artifactKey.split("\n") : []), [artifactKey]);
	const rows = useMemo(() => {
		void openVersion;
		return transcriptRows(
			items,
			running,
			(turn, group, last): FoldState => {
				// A call waiting for approval is never folded away.
				if (groupCalls(group.segments).some((call) => pendingApprovals.has(call.toolCallId))) {
					// Keep the live header too, so it does not vanish and come back around the approval.
					return group.live || openChoices.get(group.id) === true ? "open" : "inline";
				}
				const choice = openChoices.get(group.id);
				if (choice !== undefined) return choice ? "open" : "closed";
				// Split folds: only the last one may open by default (a turn that ended without an answer).
				return last ? defaultFold(turn, foldMode) : "closed";
			},
			false,
			(segments) => groupCalls(segments).some((call) => artifactRoots.has(call.toolCallId)),
		);
	}, [items, running, pendingApprovals, openChoices, openVersion, artifactRoots, foldMode]);
	const scroller = useRef<HTMLElement>(null);
	const anchor = useScrollAnchor(scroller);
	const toggleGroup = useCallback(
		(groupId: string, rowKey: string, open: boolean) => {
			// The header stays under the pointer while its fold opens or shuts; the user is reading history now.
			pinned.current = false;
			anchor(rowKey);
			openChoices.set(groupId, !open);
			bumpOpen();
		},
		[openChoices, anchor],
	);

	// The last reply can be regenerated by resending the user message before it.
	const regenerate = useMemo(() => {
		if (!idle) return undefined;
		const lastAssistant = session.items.findLastIndex((i) => i.kind === "assistant");
		const lastUser = session.items.findLastIndex((i) => i.kind === "user");
		const user = session.items[lastUser];
		if (lastAssistant < lastUser || user?.kind !== "user") return undefined;
		return () => void editMessage(user.id, user.text).catch(() => undefined);
	}, [idle, session.items, editMessage]);
	// A failed or stopped last turn can instead be resumed in place, keeping its tool calls and file changes.
	const continueTurnAction = useApp((s) => s.continueTurn);
	const canContinue =
		useApp((s) => s.connection?.status === "connected") && getClient().hasCapability("sessions.continue");
	const continueTurn = useMemo(() => {
		if (!idle || !canContinue) return undefined;
		const lastAssistant = session.items.findLast((i) => i.kind === "assistant");
		const lastUser = session.items.findLastIndex((i) => i.kind === "user");
		if (lastAssistant?.kind !== "assistant" || session.items.lastIndexOf(lastAssistant) < lastUser) return undefined;
		if (lastAssistant.stopReason !== "error" && lastAssistant.stopReason !== "aborted" && !lastAssistant.errorMessage)
			return undefined;
		return () => void continueTurnAction();
	}, [idle, canContinue, session.items, continueTurnAction]);
	const [confirmRegenerate, setConfirmRegenerate] = useState(false);
	const requestRegenerate = useMemo(() => (regenerate ? () => setConfirmRegenerate(true) : undefined), [regenerate]);
	const lastAnswerKey = rows.findLast((row) => row.kind === "answer")?.key;

	/** Tools a row shows (its calls and their nested calls), so rows re-render only for their own tools. */
	const rowTools = (calls: readonly ToolCallBlock[]): Tools => {
		const tools: Tools = Object.create(null);
		const add = (toolCallId: string) => {
			const tool = session.tools[toolCallId];
			if (tool) tools[toolCallId] = tool;
			for (const child of nestedByParent.get(toolCallId) ?? []) add(child.toolCallId);
		};
		for (const call of calls) add(call.toolCallId);
		return tools;
	};

	const activity = liveActivity(session, sendingItem !== undefined);
	const startedAt = sendingItem ? sendingItem.timestamp : running ? turnStartedAt(session) : undefined;
	const foldedLiveHeader = rows.some((row) => row.kind === "turnHeader" && row.live && !row.open);
	const openLiveHeader = rows.some((row) => row.kind === "turnHeader" && row.live && row.open);
	const activeTail = hasActiveTail(rows, session.tools);
	// The status line stays at the bottom for gaps (waiting, compacting), but yields when the last
	// segment (streaming thought or active tool) already carries its own live indicator.
	const bottomActivity =
		!foldedLiveHeader && activity !== undefined && (activity.kind === "compacting" || !activeTail)
			? activity
			: undefined;
	const showStatus = !!session.retry || bottomActivity !== undefined;
	const count = rows.length + Number(showStatus);
	const list = useRef<VirtualizerHandle>(null);
	// Whether the list follows new output. Only the user unpins it (scrolling up); reaching the bottom again,
	// End or sending a message pins it. Judging by distance alone loses to streaming: small wheel steps stay
	// within the threshold and the next resize pulls the view back down.
	const pinned = useRef(true);
	const lastOffset = useRef(0);
	const touchY = useRef<number>(undefined);
	const unpin = () => {
		pinned.current = false;
	};
	useLayoutEffect(() => {
		if (sending?.sessionId === session.sessionId) pinned.current = true;
	}, [sending, session.sessionId]);
	const cache = useMemo(() => rowCaches.get(session.sessionId), [session.sessionId]);
	useLayoutEffect(() => {
		const handle = list.current;
		return () => {
			if (!handle) return;
			rowCaches.delete(session.sessionId);
			rowCaches.set(session.sessionId, handle.cache);
			if (rowCaches.size > 20) {
				const oldest = rowCaches.keys().next().value;
				if (oldest !== undefined) rowCaches.delete(oldest);
			}
		};
	}, [session.sessionId]);
	// When a running turn ends and its process folds by itself, the answer below stays where it is on screen
	// (a view pinned to the bottom already keeps it: the list follows the end).
	const liveFolds = useRef(new Map<string, boolean>());
	useLayoutEffect(() => {
		const seen = new Map<string, boolean>();
		rows.forEach((row, i) => {
			if (row.kind !== "turnHeader") return;
			if (row.live) {
				seen.set(row.key, row.open);
				return;
			}
			const wasOpen = liveFolds.current.get(row.key);
			const next = rows[i + 1];
			if (wasOpen && !row.open && next && !pinned.current) anchor(next.key);
		});
		liveFolds.current = seen;
	}, [rows, anchor]);
	const follow = useCallback(() => {
		if (pinned.current && count) list.current?.scrollToIndex(count - 1, { align: "end" });
	}, [count]);
	useLayoutEffect(follow, [follow]);

	// Bidirectional sync between chat transcript and session tree.
	const scrollChatRequest = useTreeView((s) => s.scrollChatRequest);
	const suppressTreeSyncUntilRef = useRef(0);
	const scrollSyncTimerRef = useRef<number | undefined>(undefined);
	const rowsRef = useRef(rows);
	rowsRef.current = rows;

	useEffect(() => {
		return () => {
			if (scrollSyncTimerRef.current !== undefined) {
				window.clearTimeout(scrollSyncTimerRef.current);
				scrollSyncTimerRef.current = undefined;
			}
		};
	}, []);

	useEffect(() => {
		if (!scrollChatRequest || scrollChatRequest.sessionId !== session.sessionId) return;
		const idSet = new Set(scrollChatRequest.entryIds);
		const targetIndex = rowsRef.current.findIndex((row) => {
			if (row.kind === "item") return idSet.has(row.item.id);
			if (row.kind === "turnHeader" || row.kind === "answer") {
				return row.turn.items.some((item) => idSet.has(item.id));
			}
			return false;
		});
		if (targetIndex < 0) return;
		pinned.current = false;
		suppressTreeSyncUntilRef.current = performance.now() + 500;
		list.current?.scrollToIndex(targetIndex, { align: "start", smooth: true });
	}, [scrollChatRequest, session.sessionId]);

	const renderRow = (row: TranscriptRow) => (
		<RenderBoundary
			fallback={() => (
				<div className="flex items-center gap-1.5 text-sm text-muted-foreground">
					<CircleAlert className="size-3.5" />
					{t("chat.renderFailed")}
				</div>
			)}
		>
			{renderRowContent(row)}
		</RenderBoundary>
	);
	const renderRowContent = (row: TranscriptRow) => {
		switch (row.kind) {
			case "artifacts":
				return <ArtifactsRow calls={groupCalls(row.group)} tools={rowTools(groupCalls(row.group))} />;
			case "item":
				// The message being sent cannot be edited until it is real.
				return <ItemRow item={row.item} idle={idle && row.item !== sendingItem} branch={branches.get(row.item.id)} />;
			case "turnHeader":
				return (
					<>
						<TurnHeader
							turn={row.turn}
							group={row.group}
							first={row.first}
							live={row.live}
							open={row.open}
							tools={rowTools(groupCalls(row.group))}
							activity={row.live && !row.open ? activity : undefined}
							startedAt={startedAt}
							onToggle={() => toggleGroup(row.groupId, row.key, row.open)}
						/>
						<Collapse open={row.open}>
							<ProcessBody segments={row.group} rowTools={rowTools} pendingApprovals={pendingApprovals} />
						</Collapse>
					</>
				);
			case "segment":
				return (
					<SegmentRow
						segment={row.segment}
						tools={row.segment.type === "tools" ? rowTools(row.segment.calls) : {}}
						pendingApprovals={pendingApprovals}
					/>
				);
			case "answer":
				return (
					<AnswerRow
						turn={row.turn}
						tools={rowTools(turnCalls(row.turn))}
						isLast={row.key === lastAnswerKey}
						regenerate={row.key === lastAnswerKey ? requestRegenerate : undefined}
						retry={row.key === lastAnswerKey ? requestRegenerate : undefined}
						continueTurn={row.key === lastAnswerKey ? continueTurn : undefined}
					/>
				);
		}
	};

	return (
		<section
			aria-label={t("chat.transcript")}
			onKeyDown={(event) => {
				const target = event.target;
				if (target instanceof HTMLElement && (target.closest("input, textarea") || target.isContentEditable)) return;
				if (event.key === "ArrowUp" || event.key === "PageUp" || (event.key === " " && event.shiftKey)) unpin();
				if (event.key !== "Home" && event.key !== "End") return;
				event.preventDefault();
				pinned.current = event.key === "End";
				if (count)
					list.current?.scrollToIndex(event.key === "Home" ? 0 : count - 1, {
						align: event.key === "Home" ? "start" : "end",
					});
			}}
			// biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users can focus and scroll the transcript.
			tabIndex={0}
			onWheel={(event) => {
				if (event.deltaY < 0) unpin();
			}}
			onTouchStart={(event) => {
				touchY.current = event.touches[0]?.clientY;
			}}
			onTouchMove={(event) => {
				const y = event.touches[0]?.clientY;
				if (y !== undefined && touchY.current !== undefined && y > touchY.current) unpin();
				touchY.current = y;
			}}
			ref={scroller}
			className="argon-chat min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]"
		>
			<Virtualizer
				cache={cache}
				data={{ length: count }}
				ref={list}
				bufferSize={1000}
				onResize={follow}
				onScroll={(offset: number) => {
					const handle = list.current;
					if (!handle) return;
					const distance = handle.scrollSize - offset - handle.viewportSize;
					// Moving up away from the bottom (e.g. dragging the scrollbar) unpins; the content shrinking under
					// a pinned view also moves up, but leaves it at the bottom. Moving down near the bottom pins again.
					if (offset < lastOffset.current && distance > 1) unpin();
					else if (offset > lastOffset.current && distance < 80) pinned.current = true;
					lastOffset.current = offset;

					if (scrollSyncTimerRef.current === undefined) {
						scrollSyncTimerRef.current = window.setTimeout(() => {
							scrollSyncTimerRef.current = undefined;
							if (performance.now() < suppressTreeSyncUntilRef.current) return;
							const treeState = useTreeView.getState();
							if (!treeState.syncWithChat) return;
							const panelState = useSidePanel.getState();
							if (!(panelState.open && panelState.tab === "tree")) return;
							const currentHandle = list.current;
							if (!currentHandle) return;
							const idx = currentHandle.findItemIndex(lastOffset.current + currentHandle.viewportSize * 0.35);
							const entryId = rowEntryId(rowsRef.current, idx);
							if (!entryId) return;
							const node = findTreeNodeForEntry(treeState.snapshots[session.sessionId], entryId);
							const current = treeState.scrollHighlight;
							if (node && (current?.sessionId !== session.sessionId || current.nodeId !== node.id)) {
								treeState.setScrollHighlight(session.sessionId, node.id);
								treeState.requestFocusNode(session.sessionId, node.id);
							}
						}, 100);
					}
				}}
			>
				{(_: unknown, index: number) => {
					const row = rows[index];
					const previous = rows[index - 1];
					const notice = row?.kind === "item" && row.item.kind === "notice";
					return (
						<div
							key={row ? row.key : "status"}
							data-row-key={row?.key}
							className={cn(
								"mx-auto flow-root w-full max-w-3xl",
								compact ? "px-3" : "px-6",
								rowSpacingClass(row, previous, index),
								index === count - 1 && (compact ? "pb-6" : notice ? "pb-9" : "pb-10"),
							)}
						>
							{row ? (
								renderRow(row)
							) : session.retry ? (
								<div
									role="status"
									className="rounded-lg bg-amber-500/15 px-3 py-2 text-[0.93em] text-amber-800 dark:text-amber-300"
								>
									<Trans
										t={t}
										i18nKey="chat.retryStatus"
										shouldUnescape
										tOptions={{ interpolation: { escapeValue: true } }}
										values={{
											attempt: session.retry.attempt,
											max: session.retry.maxAttempts,
											error: session.retry.errorMessage.split("\n")[0],
										}}
										components={{ emphasis: <strong /> }}
									/>
								</div>
							) : bottomActivity ? (
								<div className={STATUS_LINE}>
									<LiveStatus
										activity={bottomActivity}
										startedAt={openLiveHeader ? undefined : startedAt}
										tools={session.tools}
									/>
								</div>
							) : null}
						</div>
					);
				}}
			</Virtualizer>
			<Dialog open={confirmRegenerate && regenerate !== undefined} onOpenChange={setConfirmRegenerate}>
				<DialogContent className="sm:max-w-md">
					<DialogHeader>
						<DialogTitle>{t("chat.confirmRegenerateTitle")}</DialogTitle>
						<DialogDescription>{t("chat.confirmRegenerateDescription")}</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button variant="outline" onClick={() => setConfirmRegenerate(false)}>
							{t("common.cancel")}
						</Button>
						<Button
							variant="destructive"
							onClick={() => {
								setConfirmRegenerate(false);
								regenerate?.();
							}}
						>
							{t("chat.regenerate")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</section>
	);
}
