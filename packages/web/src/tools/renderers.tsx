/**
 * Default renderers, one per display kind (decisions D13), plus per-tool overrides registered with
 * registerToolRenderer (codex_imagegen).
 */

import type { FileDiff, SubagentRunItem, ToolDisplay } from "@argon/shared";
import { AlertCircle, CheckCircle2, ChevronRight, Clock, Globe, ImageIcon, Loader2, XCircle } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { SubagentRunBadge } from "@/components/AgentBadge";
import { AnsiBlock } from "@/components/AnsiBlock";
import { DiffStat, DiffView } from "@/components/DiffView";
import { FileLink } from "@/components/FileLink";
import { SessionImages } from "@/components/Images";
import { Markdown } from "@/components/Markdown";
import { SubagentRow } from "@/components/subagents/SubagentRow";
import { Button } from "@/components/ui/button";
import { formatTokens, thinkingLevelLabel } from "@/lib/format";
import { backgroundSubagents, openSubagent, useSubagent } from "@/lib/subagents";
import { useTranscriptSessionId } from "@/lib/transcript/session-context";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";
import { useSidePanel } from "@/stores/side-panel";
import {
	baseRendererFor,
	registerKindRenderer,
	registerToolRenderer,
	setExtensionViewRenderer,
	type ToolView,
} from "./registry";
import { webSearchSources } from "./web-search";

type DisplayOf<K extends ToolDisplay["kind"]> = Extract<ToolDisplay, { kind: K }>;

const codeBlock = "max-h-48 overflow-auto font-mono fs-code whitespace-pre-wrap break-all";

function ArgsJson({ args }: { args: unknown }) {
	if (args === undefined) return null;
	return <pre className={cn(codeBlock, "text-muted-foreground")}>{JSON.stringify(args, null, 2)}</pre>;
}

/** Tool output and result images. Hidden for a finished change whose diff already says it all. */
function Output({ view, hideWhenDone = false }: { view: ToolView; hideWhenDone?: boolean }) {
	const sessionId = useApp((s) => s.activeSessionId);
	const tool = view.tool;
	if (!tool) return null;
	const status = tool.status;
	return (
		<>
			{tool.output && !(hideWhenDone && status === "done") && (
				<pre
					className={cn(
						"max-h-80 overflow-auto rounded-md bg-background p-2 font-mono fs-code whitespace-pre-wrap break-all",
						(status === "error" || status === "blocked") && "text-destructive",
					)}
				>
					{tool.output}
				</pre>
			)}
			{tool.imageCount && sessionId && status !== "running" ? (
				<SessionImages sessionId={sessionId} toolCallId={tool.toolCallId} count={tool.imageCount} />
			) : null}
		</>
	);
}

type FileEntry = DisplayOf<"file_change">["files"][number];

function FileHeader({ path, file, diff }: { path: string; file: FileEntry | undefined; diff?: FileDiff }) {
	const { t } = useTranslation();
	const op = file?.op === "add" || file?.op === "delete" ? file.op : undefined;
	return (
		<span className="flex min-w-0 flex-1 items-center gap-1.5 font-mono">
			{file?.op === "delete" || file?.movePath ? (
				<span className="truncate" title={path}>
					{path}
				</span>
			) : (
				<FileLink target={path} diffs={diff && [diff]} />
			)}
			{file?.movePath && (
				<span className="truncate text-muted-foreground" title={file.movePath}>
					→ {file.movePath}
				</span>
			)}
			{op && (
				<span className="shrink-0 rounded bg-muted px-1 font-sans text-[0.9em] text-muted-foreground">
					{t(`tools.fileOp.${op}`)}
				</span>
			)}
		</span>
	);
}

/** One diff per file; a change touching several files labels each one. */
function Diffs({ diffs, view }: { diffs: FileDiff[]; view: ToolView }) {
	const status = view.tool?.status;
	const settled = status === undefined || status === "done" || status === "running";
	const dim = !settled && "opacity-60";
	if (diffs.length === 1) return <DiffView diff={diffs[0]!.diff} className={cn("max-h-96", dim)} />;
	const files = view.display.kind === "file_change" ? view.display.files : [];
	return (
		<div className="space-y-2">
			{diffs.map((file, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: a patch may name the same path twice
				<div key={i} className={cn("space-y-1", dim)}>
					<div className="flex items-center gap-2 text-xs">
						<FileHeader path={file.path} file={files.find((f) => f.path === file.path)} diff={file} />
						<DiffStat diffs={[file]} />
					</div>
					<DiffView diff={file.diff} className="max-h-72" />
				</div>
			))}
		</div>
	);
}

function ShellCommand({ command }: { command: string }) {
	return (
		<pre className={codeBlock}>
			<span className="select-none text-muted-foreground">$ </span>
			{command}
		</pre>
	);
}

/** Script source with syntax highlighting (a fenced block longer than any fence inside the code). */
function ScriptSource({ display }: { display: DisplayOf<"script"> }) {
	const longest = Math.max(2, ...[...display.source.matchAll(/`+/g)].map((m) => m[0].length));
	const fence = "`".repeat(longest + 1);
	return (
		<div className="max-h-80 overflow-auto text-xs [&_.argon-markdown]:my-0">
			<Markdown text={`${fence}${display.language}\n${display.source}\n${fence}`} />
		</div>
	);
}

/** Any kind can carry a diff (e.g. from an older backend without display); show it rather than drop it. */
function DiffOrArgs({ view }: { view: ToolView }) {
	return view.tool?.diffs?.length ? <Diffs diffs={view.tool.diffs} view={view} /> : <ArgsJson args={view.args} />;
}

function ShellInline({ view, open }: { view: ToolView; open?: boolean }) {
	if (open || view.tool?.status !== "running") return null;
	const raw = view.tool.output?.trimEnd();
	if (!raw) return null;
	const lines = raw.split(/\r?\n/).slice(-5).join("\n");
	return (
		<pre className="max-h-28 overflow-hidden border-t bg-muted/25 px-3 py-2 font-mono fs-code text-muted-foreground whitespace-pre-wrap break-all">
			{lines}
		</pre>
	);
}

registerKindRenderer("shell", {
	Inline: ShellInline,
	Body: ({ view }) => {
		const command = (view.display as DisplayOf<"shell">).command;
		const showCommand = command.includes("\n") || command.length > 80 || !view.tool?.output;
		return (
			<>
				{showCommand && command && <ShellCommand command={command} />}
				<Output view={view} />
			</>
		);
	},
	Preview: ({ view }) => <ShellCommand command={(view.display as DisplayOf<"shell">).command} />,
});

registerKindRenderer("file_read", {
	Body: ({ view }) => <Output view={view} />,
});

registerKindRenderer("file_change", {
	Body: ({ view }) => (
		<>
			<DiffOrArgs view={view} />
			<Output view={view} hideWhenDone={Boolean(view.tool?.diffs?.length)} />
		</>
	),
	Preview: ({ view, diffs }) => (diffs?.length ? <Diffs diffs={diffs} view={view} /> : <ArgsJson args={view.args} />),
});

registerKindRenderer("search", {
	Body: ({ view }) => <Output view={view} />,
});

registerKindRenderer("script", {
	placesChildren: true,
	Body: ({ view }) => (
		<>
			<ScriptSource display={view.display as DisplayOf<"script">} />
			{view.renderChildren()}
			<Output view={view} />
		</>
	),
	Preview: ({ view }) => <ScriptSource display={view.display as DisplayOf<"script">} />,
});

registerKindRenderer("generic", {
	Body: ({ view }) => (
		<>
			<DiffOrArgs view={view} />
			<Output view={view} hideWhenDone={Boolean(view.tool?.diffs?.length)} />
		</>
	),
	Preview: ({ view, diffs }) => (diffs?.length ? <Diffs diffs={diffs} view={view} /> : <ArgsJson args={view.args} />),
});

function imagegenArgs(view: ToolView): { prompt?: string; path?: string } {
	const args = view.args as { prompt?: unknown; path?: unknown } | undefined;
	return {
		prompt: typeof args?.prompt === "string" ? args.prompt : undefined,
		path: typeof args?.path === "string" ? args.path : undefined,
	};
}

function ImagegenPrompt({ view }: { view: ToolView }) {
	const { t } = useTranslation();
	const { prompt, path } = imagegenArgs(view);
	if (prompt === undefined) return <ArgsJson args={view.args} />;
	return (
		<div className="space-y-1 text-xs">
			<p className="whitespace-pre-wrap break-words">{prompt}</p>
			{path && (
				<p className="text-muted-foreground">
					{t("tools.imagegen.savedTo")} <span className="font-mono break-all">{path}</span>
				</p>
			)}
		</div>
	);
}

/** Pinned cards stay visible outside process folds, including their generated image preview. */
function ImagegenInline({ view }: { view: ToolView }) {
	const { t } = useTranslation();
	const tool = view.tool;
	if (tool?.status === "running") {
		return (
			<div className="flex items-center gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
				<Loader2 className="size-3.5 animate-spin" />
				{t("tools.imagegen.generating")}
			</div>
		);
	}
	return <ImagegenArtifact view={view} />;
}

function ImagegenArtifact({ view }: { view: ToolView }) {
	const sessionId = useApp((s) => s.activeSessionId);
	const tool = view.tool;
	if (tool?.status !== "done" || !tool.imageCount || !sessionId) return null;
	return (
		<SessionImages
			sessionId={sessionId}
			toolCallId={tool.toolCallId}
			count={tool.imageCount}
			className="px-3 py-2"
			large
		/>
	);
}

registerToolRenderer("codex_imagegen", {
	Artifact: ImagegenArtifact,
	summary: (view) => imagegenArgs(view).prompt?.split(/\r\n?|\n/, 1)[0] ?? view.display.summary ?? "",
	Inline: ImagegenInline,
	Body: ({ view }) => (
		<>
			<ImagegenPrompt view={view} />
			{view.tool?.status !== "done" && <Output view={view} />}
		</>
	),
	Preview: ({ view }) => (
		<div className="flex gap-2">
			<ImageIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
			<ImagegenPrompt view={view} />
		</div>
	),
});

function WebSearchInline({ view }: { view: ToolView }) {
	const { t } = useTranslation();
	const tool = view.tool;
	if (tool?.status === "running")
		return (
			<div className="flex items-center gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
				<Loader2 className="size-3.5 animate-spin" />
				{t("tools.webSearch.running")}
			</div>
		);
	if (tool?.status !== "done") return null;
	const sources = webSearchSources(tool.output ?? "");
	if (!sources.length) return null;
	return (
		<div className="space-y-2 border-t px-3 py-2">
			<div className="flex items-center gap-2 text-xs text-muted-foreground">
				<Globe className="size-3.5" />
				{t("tools.webSearch.results")} · {sources.length}
			</div>
			<div className="grid max-h-56 gap-2 overflow-auto sm:grid-cols-2">
				{sources.map((source) => (
					<a
						key={source.url}
						href={source.url}
						target="_blank"
						rel="noopener noreferrer"
						className="min-w-0 rounded-md border p-2 text-xs hover:bg-muted"
					>
						<div className="line-clamp-2 font-medium">{source.title}</div>
						<div className="mt-1 truncate text-muted-foreground">{new URL(source.url).hostname}</div>
					</a>
				))}
			</div>
		</div>
	);
}
const webSearchRenderer = {
	Inline: WebSearchInline,
	Preview: ({ view }: { view: ToolView }) => <ArgsJson args={view.args} />,
	Body: ({ view }: { view: ToolView }) =>
		view.tool?.status === "done" ? (
			<div className="max-h-96 overflow-auto text-xs">
				<Markdown text={view.tool.output ?? ""} />
			</div>
		) : (
			<>
				<ArgsJson args={view.args} />
				<Output view={view} />
			</>
		),
};
registerToolRenderer("web_run", webSearchRenderer);
registerToolRenderer("web_search", webSearchRenderer);
registerToolRenderer("url_context", webSearchRenderer);

function formatDuration(ms: number): string {
	if (ms < 1000) return `${ms}ms`;
	const sec = ms / 1000;
	if (sec < 60) return `${sec.toFixed(1)}s`;
	const min = Math.floor(sec / 60);
	const rem = Math.round(sec % 60);
	return `${min}m ${rem}s`;
}

function SubagentStatusIcon({ status }: { status: SubagentRunItem["status"] }) {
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

function SubagentRunsInline({ view }: { view: ToolView }) {
	const { t } = useTranslation();
	const activeId = useApp((s) => s.activeSessionId);
	const activeReadOnly = useApp((s) => (s.activeSessionId ? s.sessionStates[s.activeSessionId]?.readOnly : undefined));
	const inspectSubagentSession = useApp((s) => s.inspectSubagentSession);
	const openSubagentSession = useApp((s) => s.openSubagentSession);
	const inspectSubagentInPanel = useSidePanel((s) => s.inspectSubagentInPanel);
	if (view.display.kind !== "subagent" || view.display.runs.length === 0) return null;

	const handleOpen = async (sessionPath: string) => {
		if (activeId && !activeReadOnly) {
			const state = await inspectSubagentSession(sessionPath);
			if (state) inspectSubagentInPanel(activeId, state.sessionId);
			return;
		}
		await openSubagentSession(sessionPath);
	};

	return (
		<div className="divide-y border-t">
			{view.display.runs.map((run, idx) => {
				const clickable = Boolean(run.sessionPath);
				const firstLine = (run.task.trim().split(/\r?\n/, 1)[0] ?? "").trim();
				const statusText = t(`tools.subagent.status.${run.status}`);
				return (
					<button
						key={run.sessionId ?? `${run.agent}-${idx}`}
						type="button"
						disabled={!clickable}
						title={clickable ? t("tools.subagent.openTranscript") : statusText}
						onClick={() => {
							if (run.sessionPath) void handleOpen(run.sessionPath);
						}}
						className={cn(
							"flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors",
							clickable ? "cursor-pointer hover:bg-muted/60" : "cursor-default",
						)}
					>
						<SubagentStatusIcon status={run.status} />
						<SubagentRunBadge run={run} />
						<span className="min-w-0 flex-1 truncate text-foreground/90">{firstLine || statusText}</span>
						<span className="flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
							{run.model && (
								<span className="hidden max-w-32 truncate font-mono sm:inline" title={run.model}>
									{run.model.includes("/") ? run.model.slice(run.model.indexOf("/") + 1) : run.model}
								</span>
							)}
							{run.thinkingLevel && run.thinkingLevel !== "off" && (
								<span className="hidden sm:inline">{thinkingLevelLabel(run.thinkingLevel, t)}</span>
							)}
							{run.tokens ? (
								<span className="tabular-nums">{t("context.tokens", { tokens: formatTokens(run.tokens) })}</span>
							) : null}
							{run.changedFileCount ? (
								<span>{t("tools.subagent.filesChanged", { count: run.changedFileCount })}</span>
							) : null}
							{run.durationMs ? <span className="tabular-nums">{formatDuration(run.durationMs)}</span> : null}
							{run.status === "failed" && run.error ? (
								<span className="max-w-40 truncate text-destructive" title={run.error}>
									{run.error}
								</span>
							) : null}
							{clickable && <ChevronRight className="size-3.5 text-muted-foreground" />}
						</span>
					</button>
				);
			})}
		</div>
	);
}

registerKindRenderer("subagent", {
	Inline: SubagentRunsInline,
	Body: ({ view }) => <Output view={view} />,
});

// `Agent` calls (D47): the card shows the subagent's live record from the parent session's state.
function AgentInline({ view }: { view: ToolView }) {
	const { t } = useTranslation();
	const transcriptSessionId = useTranscriptSessionId();
	const activeId = useApp((s) => s.activeSessionId);
	const sessionId = transcriptSessionId ?? activeId;
	const subagentId = view.display.kind === "agent" ? view.display.subagentId : undefined;
	const record = useSubagent(sessionId, subagentId, view.toolCallId);
	if (!record || !sessionId) return null;
	const foreground = record.mode === "foreground" && record.status === "running";
	return (
		<div className="border-t">
			<SubagentRow
				record={record}
				onOpen={() => void openSubagent(record)}
				className="hover:bg-muted/60"
				trailing={
					foreground ? (
						<Button
							type="button"
							variant="ghost"
							size="xs"
							className="shrink-0 text-muted-foreground"
							title={t("subagents.toBackgroundHint")}
							onClick={() => void backgroundSubagents(sessionId, record.id)}
						>
							{t("subagents.toBackground")}
						</Button>
					) : undefined
				}
			/>
		</div>
	);
}

registerKindRenderer("agent", {
	summary: (view) => (view.display.kind === "agent" ? view.display.description : ""),
	Inline: AgentInline,
	Body: ({ view }) => <Output view={view} />,
});

// Tools that draw themselves (pi's renderCall / renderResult, decisions D27): their own view first,
// with the regular card body one click away.
function ExtensionViewBody({ view }: { view: ToolView }) {
	const { t } = useTranslation();
	const [raw, setRaw] = useState(false);
	const ext = view.tool?.extensionView;
	const base = baseRendererFor(view);
	return (
		<div className="min-w-0 space-y-1.5">
			{raw ? (
				<>
					<base.Body view={view} />
					{!base.placesChildren && view.renderChildren()}
				</>
			) : (
				<>
					{ext?.call?.length ? <AnsiBlock lines={ext.call} /> : null}
					{ext?.result?.length ? <AnsiBlock lines={ext.result} /> : null}
					{view.renderChildren()}
				</>
			)}
			<button
				type="button"
				className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
				onClick={() => setRaw((r) => !r)}
			>
				{raw ? t("tools.extensionView") : t("tools.rawView")}
			</button>
		</div>
	);
}

function ExtensionViewInline({ view, open }: { view: ToolView; open?: boolean }) {
	const Inline = baseRendererFor(view).Inline;
	return Inline ? <Inline view={view} open={open} /> : null;
}

function ExtensionViewPreview({ view, diffs }: { view: ToolView; diffs?: FileDiff[] }) {
	const base = baseRendererFor(view);
	const Preview = base.Preview;
	return Preview ? <Preview view={view} diffs={diffs} /> : <base.Body view={view} />;
}

setExtensionViewRenderer({
	summary: (view) => {
		const base = baseRendererFor(view);
		return base.summary?.(view) ?? view.display.summary ?? "";
	},
	Body: ExtensionViewBody,
	Inline: ExtensionViewInline,
	Preview: ExtensionViewPreview,
	placesChildren: true,
});
