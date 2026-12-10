import type { FileDiff } from "@argon/shared";
import {
	ChevronLeft,
	ChevronRight,
	CircleAlert,
	CircleStop,
	Clock,
	FileSearch,
	LocateFixed,
	StepForward,
} from "lucide-react";
import { memo, type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Collapse } from "@/components/Collapse";
import { DiffStat, DiffView, diffsStats } from "@/components/DiffView";
import { OpenFileButton, openFileInPanel } from "@/components/FileLink";
import { CopyButton, IconAction, RotateCcw } from "@/components/MessageActions";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { humanizeError } from "@/lib/errors";
import { basename, formatElapsed, formatNumber } from "@/lib/format";
import { turnChanges } from "@/lib/transcript/build";
import { foldable } from "@/lib/transcript/rows";
import type { Tools, Turn } from "@/lib/transcript/types";
import { cn } from "@/lib/utils";
import { getClient, useApp } from "@/stores/app";
import { useTrajectory } from "@/stores/trajectory";

/**
 * A failed request as one line in plain words ("Request failed: Rate limited · <provider's message>"), with
 * Continue / Regenerate beside it; the raw text is one click away (docs/transcript-redesign.md, P4).
 */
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
	const [details, setDetails] = useState(false);
	const error = message ? humanizeError(message) : undefined;
	const showRaw = error !== undefined && error.raw.trim() !== error.message;
	return (
		<div className="mt-2 select-text text-[0.93em]">
			<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
				<CircleAlert className="size-4 shrink-0 text-destructive" />
				<span className="font-medium">{t("chat.requestFailed")}</span>
				{error?.kind && <span>· {t(`chat.errorKind.${error.kind}`)}</span>}
				{error?.message && (
					<span className="min-w-0 truncate text-muted-foreground" title={error.message}>
						{error.kind ? `· ${error.message}` : error.message}
					</span>
				)}
				{showRaw && (
					<button
						type="button"
						onClick={() => setDetails(!details)}
						aria-expanded={details}
						className="inline-flex shrink-0 items-center gap-0.5 text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
					>
						{t("chat.errorDetails")}
						<ChevronRight className={cn("size-3.5 transition-transform", details && "rotate-90")} />
					</button>
				)}
			</div>
			{showRaw && (
				<Collapse open={details}>
					<pre className="mt-1.5 max-h-60 overflow-auto rounded-md bg-muted/40 px-3 py-2 font-mono fs-code whitespace-pre-wrap break-all">
						{error.raw}
					</pre>
				</Collapse>
			)}
			{(continueTurn || retry) && (
				<div className="mt-2 flex flex-wrap gap-2">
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
	const timing = turn;
	const changes = useMemo(() => turnChanges(turn, tools), [turn, tools]);
	const last = turn.items.at(-1);
	const parts: ReactNode[] = [];
	// A folded turn's header already says how long it worked.
	if (timing.endedAt && !foldable(turn))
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

interface TurnFooterProps {
	turn: Turn;
	tools: Tools;
	/** The transcript's last turn: its actions show without hover. */
	last: boolean;
	regenerate?: () => void;
	/** Resume a failed or stopped last turn in place. */
	continueTurn?: () => void;
}

/** Under a turn that is not running: failure or stop notice, then actions, time and changed files. */
function TurnFooterView({ turn, tools, last, regenerate, continueTurn }: TurnFooterProps) {
	const { t } = useTranslation();
	const sessionId = useApp((s) => s.activeSessionId);
	const hasTree =
		useApp((s) => s.connection?.status === "connected") && getClient().hasCapability("sessions.trajectory");
	const lastItem = turn.items.at(-1);
	const replies = turn.entries.flatMap((entry) => (entry.type === "reply" ? [entry] : []));
	const finals = replies.filter((reply) => reply.final);
	const text = (finals.length ? finals : replies).map((reply) => reply.text).join("\n\n");
	const canLocate = Boolean(sessionId && hasTree && lastItem);
	const failed = turn.status === "failed";
	return (
		<div className="group">
			{failed && <RequestFailure message={turn.errorMessage} retry={regenerate} continueTurn={continueTurn} />}
			{turn.status === "stopped" && (
				<div className="mt-1 flex items-center gap-1.5">
					<span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-1 text-xs text-muted-foreground">
						<CircleStop className="size-3" />
						{t("chat.stopped")}
					</span>
					{continueTurn && (
						<Button variant="ghost" size="xs" title={t("chat.continueHint")} onClick={continueTurn}>
							<StepForward />
							{t("chat.continue")}
						</Button>
					)}
				</div>
			)}
			<div className="mt-1 flex min-h-7 items-center gap-0.5">
				<div
					className={cn(
						"flex gap-0.5 transition-opacity",
						!last && "opacity-0 group-focus-within:opacity-100 group-hover:opacity-100",
					)}
				>
					{text.trim() !== "" && <CopyButton text={text} />}
					{canLocate && sessionId && lastItem && (
						<IconAction
							title={t("chat.locateInTree")}
							icon={LocateFixed}
							onClick={() => void useTrajectory.getState().locate(sessionId, lastItem.id)}
						/>
					)}
					{regenerate && !failed && <IconAction title={t("chat.regenerate")} icon={RotateCcw} onClick={regenerate} />}
				</div>
				<TurnMeta turn={turn} tools={tools} />
			</div>
		</div>
	);
}

export const TurnFooter = memo(
	TurnFooterView,
	(prev, next) =>
		prev.last === next.last &&
		prev.regenerate === next.regenerate &&
		prev.continueTurn === next.continueTurn &&
		prev.turn.status === next.turn.status &&
		prev.turn.items.length === next.turn.items.length &&
		prev.turn.items.every((item, i) => item === next.turn.items[i]) &&
		Object.keys(next.tools).length === Object.keys(prev.tools).length &&
		Object.keys(next.tools).every((key) => prev.tools[key] === next.tools[key]),
);
