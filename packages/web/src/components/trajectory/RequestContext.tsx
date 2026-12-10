import type { AvailableToolInfo, EntryTrace, TraceHeaderChange, TrajectoryRequest } from "@argon/shared";
import { ChevronDown, ChevronRight } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { CopyButton } from "@/components/MessageActions";
import { formatDuration, formatTokens } from "@/lib/format";
import {
	buildContextBreakdown,
	type ContextCategory,
	type ContextCategoryKey,
	type ContextToolEntry,
	promptTokensOf,
} from "@/lib/request-context";
import { timeToFirstToken } from "@/lib/trajectory";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";
import { TraceSection, useEntryTrace } from "./trace";

const CATEGORY_COLORS: Record<ContextCategoryKey, string> = {
	system: "bg-zinc-400",
	builtinTools: "bg-teal-500",
	extensionTools: "bg-violet-500",
	mcpTools: "bg-orange-500",
	history: "bg-blue-500",
	new: "bg-sky-300",
};

function percentOf(part: number, whole: number | undefined): string {
	if (!whole || whole <= 0) return "";
	const value = (part / whole) * 100;
	return `${value < 10 ? value.toFixed(1) : Math.round(value)}%`;
}

type RequestLike = Pick<TrajectoryRequest, "entryId" | "model" | "usage" | "durationMs" | "generationMs">;

function NoTrace() {
	const { t } = useTranslation();
	return (
		<div className="space-y-3">
			<div className="rounded-lg border border-dashed bg-muted/20 p-3.5 text-muted-foreground">
				<p className="font-medium text-foreground">{t("trajectory.requestInfo.noTraceTitle")}</p>
				<p className="mt-1 leading-relaxed">{t("trajectory.requestInfo.noTraceDescription")}</p>
			</div>
		</div>
	);
}

/** Status, model and timing of one request: one line of facts, no section. */
function RequestFacts({ step, trace }: { step: RequestLike; trace?: EntryTrace }) {
	const { t } = useTranslation();
	const ttft = timeToFirstToken(step);
	const facts: { label: string; value: string; tone?: "error" }[] = [];
	if (trace?.status !== undefined)
		facts.push({
			label: t("trajectory.requestInfo.status"),
			value: String(trace.status),
			...(trace.status >= 400 ? { tone: "error" as const } : {}),
		});
	if (trace?.thinkingLevel) facts.push({ label: t("trajectory.requestInfo.thinking"), value: trace.thinkingLevel });
	if (ttft !== undefined) facts.push({ label: t("trajectory.requestInfo.ttft"), value: formatDuration(ttft) });
	if (step.generationMs !== undefined)
		facts.push({ label: t("trajectory.requestInfo.generation"), value: formatDuration(step.generationMs) });
	if (step.durationMs !== undefined)
		facts.push({ label: t("trajectory.requestInfo.duration"), value: formatDuration(step.durationMs) });
	if (facts.length === 0) return null;
	return (
		<dl className="grid grid-cols-[repeat(auto-fill,minmax(5.5rem,1fr))] gap-x-3 gap-y-1.5 rounded-lg border px-3 py-2">
			{facts.map((fact) => (
				<div key={fact.label} className="min-w-0">
					<dt className="text-[10.5px] text-muted-foreground">{fact.label}</dt>
					<dd
						className={cn("truncate font-mono text-[11px] tabular-nums", fact.tone === "error" && "text-destructive")}
					>
						{fact.value}
					</dd>
				</div>
			))}
		</dl>
	);
}

/** What changed in the system prompt and tools since the previous request on this branch. */
function HeaderChanges({ change, systemPrompt }: { change: TraceHeaderChange; systemPrompt?: string }) {
	const { t } = useTranslation();
	const [showPrevious, setShowPrevious] = useState(false);
	if (change.kind !== "changed") return null;
	return (
		<section className="space-y-2 rounded-lg border px-3 py-2.5">
			<h3 className="text-[11px] font-medium text-foreground">{t("trajectory.requestInfo.changes.title")}</h3>
			<ul className="space-y-1.5 text-[11px]">
				{change.systemChanged && (
					<li className="space-y-1">
						<div className="flex items-center justify-between gap-2">
							<span>{t("trajectory.requestInfo.changes.system")}</span>
							{change.previousSystemPrompt !== undefined && (
								<button
									type="button"
									onClick={() => setShowPrevious((v) => !v)}
									className="inline-flex items-center gap-0.5 text-muted-foreground hover:text-foreground"
								>
									{showPrevious ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
									{t("trajectory.requestInfo.changes.showPrevious")}
								</button>
							)}
						</div>
						{showPrevious && change.previousSystemPrompt !== undefined && (
							<PromptDiff before={change.previousSystemPrompt} after={systemPrompt ?? ""} />
						)}
					</li>
				)}
				{!change.systemChanged && !change.addedTools?.length && !change.removedTools?.length && (
					<li>{t("trajectory.requestInfo.changes.toolSchemas")}</li>
				)}
				{change.addedTools && change.addedTools.length > 0 && (
					<ToolNames label={t("trajectory.requestInfo.changes.addedTools")} names={change.addedTools} tone="added" />
				)}
				{change.removedTools && change.removedTools.length > 0 && (
					<ToolNames
						label={t("trajectory.requestInfo.changes.removedTools")}
						names={change.removedTools}
						tone="removed"
					/>
				)}
			</ul>
		</section>
	);
}

function ToolNames({ label, names, tone }: { label: string; names: string[]; tone: "added" | "removed" }) {
	return (
		<li className="flex flex-wrap items-center gap-1">
			<span className="mr-0.5">{label}</span>
			{names.map((name) => (
				<span
					key={name}
					className={cn(
						"rounded px-1.5 py-0.5 font-mono text-[10px]",
						tone === "added"
							? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
							: "bg-destructive/10 text-destructive line-through",
					)}
				>
					{name}
				</span>
			))}
		</li>
	);
}

/** Line diff of two prompts, unchanged runs collapsed to a count: prompts are long and change in a few places. */
function PromptDiff({ before, after }: { before: string; after: string }) {
	const { t } = useTranslation();
	const lines = useMemo(() => diffLines(before.split("\n"), after.split("\n")), [before, after]);
	return (
		<pre className="max-h-72 overflow-auto rounded border bg-muted/20 py-1 font-mono text-[10px] leading-relaxed">
			{lines.map((line) =>
				line.kind === "same" ? (
					<div key={line.id} className="px-2 text-muted-foreground/70">
						{t("trajectory.requestInfo.changes.unchangedLines", { count: line.count })}
					</div>
				) : (
					<div
						key={line.id}
						className={cn(
							"whitespace-pre-wrap break-words px-2",
							line.kind === "added"
								? "bg-emerald-500/10 text-emerald-800 dark:text-emerald-200"
								: "bg-destructive/10 text-destructive",
						)}
					>
						{line.kind === "added" ? "+ " : "- "}
						{line.text}
					</div>
				),
			)}
		</pre>
	);
}

type DiffLine = { id: number } & ({ kind: "same"; count: number } | { kind: "added" | "removed"; text: string });

/** LCS line diff; prompts are a few hundred lines, so the quadratic table is fine. */
export function diffLines(a: string[], b: string[]): DiffLine[] {
	const n = a.length;
	const m = b.length;
	const table: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
	for (let i = n - 1; i >= 0; i--)
		for (let j = m - 1; j >= 0; j--)
			table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
	const out: DiffLine[] = [];
	const same = () => {
		const last = out.at(-1);
		if (last?.kind === "same") last.count += 1;
		else out.push({ id: out.length, kind: "same", count: 1 });
	};
	let i = 0;
	let j = 0;
	while (i < n || j < m) {
		if (i < n && j < m && a[i] === b[j]) {
			same();
			i++;
			j++;
		} else if (j < m && (i >= n || table[i]![j + 1]! >= table[i + 1]![j]!)) {
			out.push({ id: out.length, kind: "added", text: b[j]! });
			j++;
		} else {
			out.push({ id: out.length, kind: "removed", text: a[i]! });
			i++;
		}
	}
	return out;
}

/** Expandable row of the category list: color, name, tokens, share of the window. */
function CategoryRow({
	color,
	label,
	count,
	tokens,
	share,
	children,
}: {
	color: string;
	label: string;
	count?: number;
	tokens: string;
	share: string;
	children?: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const expandable = Boolean(children);
	const body = (
		<>
			<span className="flex w-3 shrink-0 justify-center text-muted-foreground">
				{expandable && (open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />)}
			</span>
			<span className={cn("size-2.5 shrink-0 rounded-sm", color)} />
			<span className="min-w-0 flex-1 truncate text-foreground">
				{label}
				{count !== undefined && <span className="ml-1.5 text-muted-foreground tabular-nums">{count}</span>}
			</span>
			<span className="w-14 shrink-0 text-right font-mono tabular-nums">{tokens}</span>
			<span className="w-12 shrink-0 text-right font-mono tabular-nums text-muted-foreground">{share}</span>
		</>
	);
	return (
		<div>
			{expandable ? (
				<button
					type="button"
					aria-expanded={open}
					onClick={() => setOpen((v) => !v)}
					className="flex w-full items-center gap-2 rounded px-1 py-1.5 text-left hover:bg-muted/50"
				>
					{body}
				</button>
			) : (
				<div className="flex items-center gap-2 px-1 py-1.5">{body}</div>
			)}
			{open && children && <div className="mb-1.5 ml-5 space-y-1">{children}</div>}
		</div>
	);
}

function ToolRow({ tool, window }: { tool: ContextToolEntry; window?: number }) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	return (
		<div className="rounded border bg-muted/20">
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen((v) => !v)}
				className="flex w-full items-center gap-2 px-2 py-1 text-left text-[11px] hover:bg-muted/50"
			>
				<span className="min-w-0 flex-1 truncate font-mono text-foreground">{tool.name}</span>
				<span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
					≈{formatTokens(tool.tokens)}
					{window ? ` · ${percentOf(tool.tokens, window)}` : ""}
				</span>
			</button>
			{open && (
				<div className="space-y-1.5 border-t px-2 py-1.5">
					{tool.description ? (
						<p className="whitespace-pre-wrap break-words text-[11px] leading-relaxed text-muted-foreground">
							{tool.description}
						</p>
					) : (
						<p className="text-[11px] text-muted-foreground">{t("trajectory.context.noDescription")}</p>
					)}
					{tool.parametersJson && (
						<pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded border bg-background p-1.5 font-mono text-[10px] leading-relaxed">
							{tool.parametersJson}
						</pre>
					)}
				</div>
			)}
		</div>
	);
}

function MessageRow({
	message,
	tokensPerChar,
}: {
	message: EntryTrace["contextMessages"][number];
	tokensPerChar: number;
}) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const text = message.fullText ?? message.preview;
	return (
		<div className="rounded border bg-muted/20">
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen((v) => !v)}
				className="flex w-full items-center gap-2 px-2 py-1 text-left text-[11px] hover:bg-muted/50"
			>
				<span className="shrink-0 font-mono text-[10px] text-muted-foreground">#{message.index + 1}</span>
				<span className="shrink-0 rounded bg-muted px-1 font-mono text-[10px] text-foreground">{message.role}</span>
				<span className="min-w-0 flex-1 truncate text-muted-foreground">{message.preview}</span>
				<span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
					≈{formatTokens(Math.round(message.chars * tokensPerChar))}
				</span>
			</button>
			{open && (
				<div className="border-t px-2 py-1.5">
					<div className="flex justify-end">
						<CopyButton text={text} />
					</div>
					<p className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-foreground/90">
						{text}
					</p>
					{message.fullText === undefined && (
						<p className="mt-1 text-[10px] text-muted-foreground">{t("trajectory.context.previewOnly")}</p>
					)}
				</div>
			)}
		</div>
	);
}

function MessageList({
	messages,
	tokensPerChar,
	sortable,
}: {
	messages: EntryTrace["contextMessages"];
	tokensPerChar: number;
	sortable?: boolean;
}) {
	const { t } = useTranslation();
	const [bySize, setBySize] = useState(Boolean(sortable));
	const ordered = useMemo(
		() => (bySize ? [...messages].sort((a, b) => b.chars - a.chars) : messages),
		[messages, bySize],
	);
	return (
		<>
			{sortable && messages.length > 1 && (
				<fieldset
					aria-label={t("trajectory.context.sortLabel")}
					className="flex w-fit items-center rounded border bg-muted/40 p-0.5 text-[10px]"
				>
					{([true, false] as const).map((value) => (
						<button
							key={String(value)}
							type="button"
							aria-pressed={bySize === value}
							onClick={() => setBySize(value)}
							className={cn(
								"rounded-xs px-1.5 py-0.5 transition-colors",
								bySize === value
									? "bg-background font-medium text-foreground shadow-2xs"
									: "text-muted-foreground hover:text-foreground",
							)}
						>
							{value ? t("trajectory.context.sortBySize") : t("trajectory.context.sortByOrder")}
						</button>
					))}
				</fieldset>
			)}
			{ordered.map((message) => (
				<MessageRow key={message.index} message={message} tokensPerChar={tokensPerChar} />
			))}
		</>
	);
}

function NotLoadedTools({ tools }: { tools: AvailableToolInfo[] }) {
	const { t } = useTranslation();
	if (tools.length === 0) return null;
	return (
		<TraceSection
			title={
				<span>
					{t("trajectory.context.notLoaded")}
					<span className="ml-1.5 font-normal text-muted-foreground tabular-nums">{tools.length}</span>
				</span>
			}
		>
			<p className="mb-1.5 text-[10px] leading-relaxed text-muted-foreground">
				{t("trajectory.context.notLoadedHint")}
			</p>
			<div className="space-y-0.5">
				{tools.map((tool) => (
					<div key={tool.name} className="flex items-center gap-2 text-[11px]" title={tool.description}>
						<span className="min-w-0 flex-1 truncate font-mono">{tool.name}</span>
						<span className="shrink-0 rounded bg-muted px-1 font-mono text-[10px] text-muted-foreground">
							{tool.exposure && tool.exposure !== "direct" ? tool.exposure : t("trajectory.context.notInPreset")}
						</span>
					</div>
				))}
			</div>
		</TraceSection>
	);
}

/** Claude-Code-style view of what one model request was made of, against the model's context window. */
export function RequestContext({
	sessionId,
	request: current,
	fallbackContextWindow,
}: {
	sessionId: string;
	request: RequestLike;
	fallbackContextWindow?: number;
}) {
	const { t } = useTranslation();
	const models = useApp((s) => s.models);
	const availableTools = useApp((s) => s.availableTools);
	const { trace, loading } = useEntryTrace(sessionId, current.entryId);
	const breakdown = useMemo(
		() => (trace ? buildContextBreakdown(trace, current.usage, availableTools) : undefined),
		[trace, current.usage, availableTools],
	);

	const window =
		models.find((m) => `${m.provider}/${m.id}` === current.model || m.id === current.model)?.contextWindow ??
		fallbackContextWindow;
	const promptTokens = breakdown?.promptTokens ?? promptTokensOf(current.usage);

	const summary = (
		<div className="space-y-2 rounded-lg border p-3">
			<div className="flex items-baseline justify-between gap-2">
				<span className="text-sm font-medium text-foreground">
					{promptTokens === undefined
						? t("trajectory.context.unknownUsage")
						: window
							? t("trajectory.context.usedPercent", { percent: percentOf(promptTokens, window) })
							: t("trajectory.context.usedTokens", { tokens: formatTokens(promptTokens) })}
				</span>
				{promptTokens !== undefined && window ? (
					<span className="font-mono text-[11px] tabular-nums text-muted-foreground">
						{formatTokens(promptTokens)} / {formatTokens(window)}
					</span>
				) : null}
			</div>
			<div className="flex h-2 w-full overflow-hidden rounded-full bg-muted">
				{breakdown
					? breakdown.categories.map((cat) =>
							cat.tokens > 0 ? (
								<div
									key={cat.key}
									className={CATEGORY_COLORS[cat.key]}
									style={{ width: `${(cat.tokens / (window ?? breakdown.promptTokens)) * 100}%` }}
									title={`${t(`trajectory.context.category.${cat.key}`)}: ≈${formatTokens(cat.tokens)}`}
								/>
							) : null,
						)
					: promptTokens !== undefined &&
						window && (
							<div className="bg-blue-500" style={{ width: `${Math.min(100, (promptTokens / window) * 100)}%` }} />
						)}
			</div>
			{current.model && <p className="truncate font-mono text-[10px] text-muted-foreground">{current.model}</p>}
		</div>
	);

	if (loading && !trace) {
		return (
			<div className="space-y-3">
				<div className="py-6 text-center text-muted-foreground">{t("common.loading")}</div>
			</div>
		);
	}

	if (!trace || !breakdown) {
		return (
			<div className="space-y-3">
				{summary}
				<RequestFacts step={current} />
				<NoTrace />
			</div>
		);
	}

	const tokensPerChar = trace.breakdown.totalChars > 0 ? breakdown.promptTokens / trace.breakdown.totalChars : 0;
	const historyMessages = trace.contextMessages.filter((m) => !m.isNew);
	const newMessages = trace.contextMessages.filter((m) => m.isNew);
	const free = window ? Math.max(0, window - breakdown.promptTokens) : undefined;
	const row = (cat: ContextCategory, count: number | undefined, children?: ReactNode) => (
		<CategoryRow
			key={cat.key}
			color={CATEGORY_COLORS[cat.key]}
			label={t(`trajectory.context.category.${cat.key}`)}
			count={count}
			tokens={`≈${formatTokens(cat.tokens)}`}
			share={percentOf(cat.tokens, window ?? breakdown.promptTokens)}
		>
			{children}
		</CategoryRow>
	);

	return (
		<div className="space-y-3">
			{summary}
			<RequestFacts step={current} trace={trace} />
			{trace.header && <HeaderChanges change={trace.header} systemPrompt={trace.systemPrompt} />}

			<section className="rounded-lg border px-1.5 py-1 text-[11px]">
				{breakdown.categories.map((cat) => {
					if (cat.tools) {
						if (cat.tools.length === 0) return null;
						return row(
							cat,
							cat.tools.length,
							cat.tools.map((tool) => <ToolRow key={tool.name} tool={tool} window={window} />),
						);
					}
					if (cat.key === "system") {
						return row(
							cat,
							undefined,
							trace.systemPrompt ? (
								<div className="rounded border bg-muted/20">
									<div className="flex justify-end px-1 pt-1">
										<CopyButton text={trace.systemPrompt} />
									</div>
									<pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words px-2 pb-2 font-mono text-[10px] leading-relaxed">
										{trace.systemPrompt}
									</pre>
								</div>
							) : undefined,
						);
					}
					const messages = cat.key === "history" ? historyMessages : newMessages;
					return row(
						cat,
						messages.length,
						messages.length > 0 ? (
							<MessageList messages={messages} tokensPerChar={tokensPerChar} sortable={cat.key === "history"} />
						) : undefined,
					);
				})}
				{free !== undefined && (
					<CategoryRow
						color="border border-dashed border-muted-foreground/40"
						label={t("trajectory.context.free")}
						tokens={formatTokens(free)}
						share={percentOf(free, window)}
					/>
				)}
			</section>

			<p className="text-[10px] leading-relaxed text-muted-foreground">
				{breakdown.estimated ? t("trajectory.context.estimatedHint") : t("trajectory.context.scaledHint")}
				{current.usage && current.usage.output > 0 && (
					<> {t("trajectory.context.outputHint", { tokens: formatTokens(current.usage.output) })}</>
				)}
			</p>

			<NotLoadedTools tools={breakdown.notLoadedTools} />
		</div>
	);
}
