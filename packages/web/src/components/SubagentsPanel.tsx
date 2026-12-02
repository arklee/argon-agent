import type { SessionState, SubagentRunItem } from "@argon/shared";
import { AlertCircle, CheckCircle2, ChevronRight, Clock, Loader2, XCircle } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { formatTokens, thinkingLevelLabel } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useActiveSession, useApp } from "@/stores/app";

interface SessionSubagentEntry {
	key: string;
	run: SubagentRunItem;
}

function collectSessionSubagents(session: SessionState | undefined): SessionSubagentEntry[] {
	if (!session) return [];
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
function useSubagentOwnerSession(): { owner: SessionState | undefined; viewingChildId?: string } {
	const active = useActiveSession();
	const parentId = useApp((s) =>
		active?.readOnly ? (s.subagentParents[active.sessionId]?.sessionId ?? active.parentSessionId) : undefined,
	);
	const parent = useApp((s) => (parentId ? s.sessionStates[parentId] : undefined));
	if (active?.readOnly && parent) {
		return { owner: parent, viewingChildId: active.sessionId };
	}
	return { owner: active, viewingChildId: undefined };
}

export function useSessionSubagentsSummary(): { activeCount: number; totalCount: number } {
	const { owner } = useSubagentOwnerSession();
	return useMemo(() => {
		const all = collectSessionSubagents(owner);
		const activeCount = all.filter((e) => e.run.status === "running" || e.run.status === "queued").length;
		return { activeCount, totalCount: all.length };
	}, [owner]);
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
	onOpen: (path: string) => void;
}) {
	const { t } = useTranslation();
	const { run } = entry;
	const clickable = Boolean(run.sessionPath);
	const firstLine = (run.task.trim().split(/\r?\n/, 1)[0] ?? "").trim();
	const badge = run.index === undefined ? run.agent : `${run.agent} #${run.index}`;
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
				if (run.sessionPath) onOpen(run.sessionPath);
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
					<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium">{badge}</span>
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

/** Right side-panel tab listing all running and finished subagents in the current session. */
export function SubagentsTab(_props: { cwd: string }) {
	const { t } = useTranslation();
	const openSubagentSession = useApp((s) => s.openSubagentSession);
	const { owner, viewingChildId } = useSubagentOwnerSession();

	const { active, finished, total } = useMemo(() => {
		const all = collectSessionSubagents(owner);
		const activeList: SessionSubagentEntry[] = [];
		const finishedList: SessionSubagentEntry[] = [];
		for (const entry of all) {
			if (entry.run.status === "running" || entry.run.status === "queued") activeList.push(entry);
			else finishedList.push(entry);
		}
		return { active: activeList, finished: finishedList.reverse(), total: all.length };
	}, [owner]);

	if (total === 0) {
		return (
			<div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-muted-foreground">
				{t("tools.subagent.empty")}
			</div>
		);
	}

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
								<RunRow
									key={entry.key}
									entry={entry}
									selected={Boolean(viewingChildId && entry.run.sessionId === viewingChildId)}
									onOpen={(path) => void openSubagentSession(path)}
								/>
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
								<RunRow
									key={entry.key}
									entry={entry}
									selected={Boolean(viewingChildId && entry.run.sessionId === viewingChildId)}
									onOpen={(path) => void openSubagentSession(path)}
								/>
							))}
						</div>
					</div>
				)}
			</div>
		</div>
	);
}
