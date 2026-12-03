import type { AvailableToolInfo, EntryTrace, SessionTreeNode, SessionTreeStep } from "@argon/shared";
import { ChevronDown, ChevronRight } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { CopyButton } from "@/components/MessageActions";
import { TraceSection, UsageSummaryGrid, useEntryTrace } from "@/components/SessionTreeDetails";
import { formatNumber, formatTokens } from "@/lib/format";
import {
	buildContextBreakdown,
	type ContextCategory,
	type ContextCategoryKey,
	type ContextToolEntry,
	promptTokensOf,
} from "@/lib/tree-context";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";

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

/** The LLM calls of a node, and which one the context/raw tabs show (the selected one, else the last). */
function useLlmSelection(node: SessionTreeNode, step?: SessionTreeStep) {
	const llmSteps = useMemo(() => node.steps.filter((s) => s.kind === "llm_call"), [node.steps]);
	const current = step?.kind === "llm_call" ? step : llmSteps[llmSteps.length - 1];
	return { llmSteps, current };
}

function LlmCallPicker({
	llmSteps,
	current,
	onSelect,
}: {
	llmSteps: SessionTreeStep[];
	current: SessionTreeStep;
	onSelect: (entryId: string) => void;
}) {
	const { t } = useTranslation();
	if (llmSteps.length < 2) return null;
	return (
		<div className="flex flex-wrap items-center gap-1">
			<span className="mr-1 text-[11px] text-muted-foreground">{t("tree.stepKind.llmCall")}</span>
			{llmSteps.map((s, index) => (
				<button
					key={s.entryId}
					type="button"
					aria-pressed={s.entryId === current.entryId}
					onClick={() => onSelect(s.entryId)}
					className={cn(
						"rounded px-1.5 py-0.5 font-mono text-[10px] transition-colors",
						s.entryId === current.entryId
							? "bg-primary/15 font-medium text-primary"
							: "bg-muted text-muted-foreground hover:text-foreground",
					)}
				>
					#{index + 1}
				</button>
			))}
		</div>
	);
}

function NoTrace({ step }: { step: SessionTreeStep }) {
	const { t } = useTranslation();
	return (
		<div className="space-y-3">
			<div className="rounded-lg border border-dashed bg-muted/20 p-3.5 text-muted-foreground">
				<p className="font-medium text-foreground">{t("tree.request.noTraceTitle")}</p>
				<p className="mt-1 leading-relaxed">{t("tree.request.noTraceDescription")}</p>
			</div>
			{step.usage && <UsageSummaryGrid usage={step.usage} />}
		</div>
	);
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
						<p className="text-[11px] text-muted-foreground">{t("tree.toolCall.noDescription")}</p>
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
						<p className="mt-1 text-[10px] text-muted-foreground">{t("tree.context.previewOnly")}</p>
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
					aria-label={t("tree.context.sortLabel")}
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
							{value ? t("tree.context.sortBySize") : t("tree.context.sortByOrder")}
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
					{t("tree.context.notLoaded")}
					<span className="ml-1.5 font-normal text-muted-foreground tabular-nums">{tools.length}</span>
				</span>
			}
		>
			<p className="mb-1.5 text-[10px] leading-relaxed text-muted-foreground">{t("tree.context.notLoadedHint")}</p>
			<div className="space-y-0.5">
				{tools.map((tool) => (
					<div key={tool.name} className="flex items-center gap-2 text-[11px]" title={tool.description}>
						<span className="min-w-0 flex-1 truncate font-mono">{tool.name}</span>
						<span className="shrink-0 rounded bg-muted px-1 font-mono text-[10px] text-muted-foreground">
							{tool.exposure && tool.exposure !== "direct" ? tool.exposure : t("tree.context.notInPreset")}
						</span>
					</div>
				))}
			</div>
		</TraceSection>
	);
}

/** Claude-Code-style view of what one model request was made of, against the model's context window. */
export function TreeContextTab({
	sessionId,
	node,
	step,
	fallbackContextWindow,
	onSelectStep,
}: {
	sessionId: string;
	node: SessionTreeNode;
	step?: SessionTreeStep;
	fallbackContextWindow?: number;
	onSelectStep: (entryId: string) => void;
}) {
	const { t } = useTranslation();
	const { llmSteps, current } = useLlmSelection(node, step);
	const models = useApp((s) => s.models);
	const availableTools = useApp((s) => s.availableTools);
	const { trace, loading } = useEntryTrace(sessionId, current?.entryId);
	const breakdown = useMemo(
		() => (trace ? buildContextBreakdown(trace, current?.usage, availableTools) : undefined),
		[trace, current?.usage, availableTools],
	);

	if (!current) {
		return (
			<div className="rounded-lg border border-dashed bg-muted/20 p-3.5 text-muted-foreground">
				{t("tree.request.noLlmCall")}
			</div>
		);
	}

	const window =
		models.find((m) => `${m.provider}/${m.id}` === current.model || m.id === current.model)?.contextWindow ??
		fallbackContextWindow;
	const promptTokens = breakdown?.promptTokens ?? promptTokensOf(current.usage);
	const picker = <LlmCallPicker llmSteps={llmSteps} current={current} onSelect={onSelectStep} />;

	const summary = (
		<div className="space-y-2 rounded-lg border p-3">
			<div className="flex items-baseline justify-between gap-2">
				<span className="text-sm font-medium text-foreground">
					{promptTokens === undefined
						? t("tree.context.unknownUsage")
						: window
							? t("tree.context.usedPercent", { percent: percentOf(promptTokens, window) })
							: t("tree.context.usedTokens", { tokens: formatTokens(promptTokens) })}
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
									title={`${t(`tree.context.category.${cat.key}`)}: ≈${formatTokens(cat.tokens)}`}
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
				{picker}
				<div className="py-6 text-center text-muted-foreground">{t("common.loading")}</div>
			</div>
		);
	}

	if (!trace || !breakdown) {
		return (
			<div className="space-y-3">
				{picker}
				{summary}
				<NoTrace step={current} />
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
			label={t(`tree.context.category.${cat.key}`)}
			count={count}
			tokens={`≈${formatTokens(cat.tokens)}`}
			share={percentOf(cat.tokens, window ?? breakdown.promptTokens)}
		>
			{children}
		</CategoryRow>
	);

	return (
		<div className="space-y-3">
			{picker}
			{summary}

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
						label={t("tree.context.free")}
						tokens={formatTokens(free)}
						share={percentOf(free, window)}
					/>
				)}
			</section>

			<p className="text-[10px] leading-relaxed text-muted-foreground">
				{breakdown.estimated ? t("tree.context.estimatedHint") : t("tree.context.scaledHint")}
				{current.usage && current.usage.output > 0 && (
					<> {t("tree.context.outputHint", { tokens: formatTokens(current.usage.output) })}</>
				)}
			</p>

			<NotLoadedTools tools={breakdown.notLoadedTools} />

			{current.usage && (
				<section className="space-y-1.5">
					<h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
						{t("tree.inspector.usage")}
					</h3>
					<UsageSummaryGrid usage={current.usage} />
				</section>
			)}
		</div>
	);
}

/** The request as it went over the wire, for debugging providers. */
export function TreeRawTab({
	sessionId,
	node,
	step,
}: {
	sessionId: string;
	node: SessionTreeNode;
	step?: SessionTreeStep;
}) {
	const { t } = useTranslation();
	const { current } = useLlmSelection(node, step);
	const { trace, loading } = useEntryTrace(sessionId, current?.entryId);

	if (!current) {
		return (
			<div className="rounded-lg border border-dashed bg-muted/20 p-3.5 text-muted-foreground">
				{t("tree.request.noLlmCall")}
			</div>
		);
	}
	if (loading && !trace) {
		return <div className="py-6 text-center text-muted-foreground">{t("common.loading")}</div>;
	}
	if (!trace) return <NoTrace step={current} />;

	return (
		<div className="space-y-3">
			<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/20 px-2.5 py-2">
				<div className="flex min-w-0 items-center gap-1.5">
					{trace.status !== undefined && (
						<span
							className={cn(
								"rounded px-1.5 py-0.5 font-mono text-[10px] font-medium",
								trace.status >= 200 && trace.status < 300
									? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
									: "bg-destructive/15 text-destructive",
							)}
						>
							HTTP {trace.status}
						</span>
					)}
					{(trace.provider || trace.model) && (
						<span className="truncate font-mono text-[11px] text-foreground">
							{trace.provider && trace.model ? `${trace.provider}/${trace.model}` : (trace.model ?? trace.provider)}
						</span>
					)}
				</div>
				<span className="font-mono text-[10px] tabular-nums text-muted-foreground">
					{t("tree.request.chars", { count: trace.breakdown.totalChars })}
				</span>
			</div>

			{trace.responseHeaders && (
				<TraceSection title={t("tree.request.responseHeaders")}>
					<div className="space-y-0.5 font-mono text-[10px]">
						{Object.entries(trace.responseHeaders).map(([k, v]) => (
							<div key={k} className="flex gap-1.5 break-all">
								<span className="text-muted-foreground">{k}:</span>
								<span>{v}</span>
							</div>
						))}
					</div>
				</TraceSection>
			)}

			{trace.payloadJson ? (
				<section className="space-y-1">
					<div className="flex items-center justify-between gap-2">
						<h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
							{t("tree.request.payload")}
							<span className="ml-1.5 font-mono normal-case tabular-nums">
								{formatNumber(trace.payloadJson.length)}
							</span>
						</h3>
						<CopyButton text={trace.payloadJson} />
					</div>
					{trace.payloadTruncated && (
						<p className="text-[11px] text-amber-600 dark:text-amber-400">{t("tree.request.truncated")}</p>
					)}
					<pre className="max-h-[32rem] overflow-auto whitespace-pre-wrap break-words rounded-lg border bg-muted/20 p-2 font-mono text-[10px] leading-relaxed">
						{trace.payloadJson}
					</pre>
				</section>
			) : (
				<p className="text-muted-foreground">{t("tree.request.noPayload")}</p>
			)}
		</div>
	);
}
