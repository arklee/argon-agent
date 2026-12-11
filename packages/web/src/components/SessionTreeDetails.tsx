import type {
	AvailableToolInfo,
	LiveHttpExchange,
	SessionTreeNestedCall,
	SessionTreeStep,
	UsageInfo,
} from "@argon/shared";
import {
	ArrowLeft,
	Brain,
	ChevronDown,
	ChevronRight,
	CircleCheck,
	CircleDashed,
	CircleX,
	GitBranch,
	GitCommitHorizontal,
	ImageIcon,
	MessageSquare,
	Wrench,
} from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { CopyButton } from "@/components/MessageActions";
import type { t as i18nT } from "@/i18n";
import { formatCurrency, formatDuration, formatNumber, formatTokens, relativeTime } from "@/lib/format";
import { cacheHitPercent } from "@/lib/tree-stats";
import { type PairedToolCall, summarizeToolArgs, type TurnTimelineItem } from "@/lib/tree-steps";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";

export function stepKindLabel(kind: SessionTreeStep["kind"], translate: typeof i18nT): string {
	switch (kind) {
		case "user":
			return translate("tree.stepKind.user");
		case "llm_call":
			return translate("tree.stepKind.llmCall");
		case "tool_result":
			return translate("tree.stepKind.toolResult");
		case "compaction":
			return translate("tree.stepKind.compaction");
		case "branch_summary":
			return translate("tree.stepKind.branchSummary");
		default:
			return translate("tree.stepKind.custom");
	}
}

export function StepKindIcon({ kind }: { kind: SessionTreeStep["kind"] }) {
	switch (kind) {
		case "user":
			return <MessageSquare className="size-3 shrink-0 text-sky-500" />;
		case "llm_call":
			return <GitCommitHorizontal className="size-3 shrink-0 text-primary" />;
		case "tool_result":
			return <Wrench className="size-3 shrink-0 text-amber-500" />;
		default:
			return <GitBranch className="size-3 shrink-0 text-muted-foreground" />;
	}
}

function nestedStatusIcon(status: SessionTreeNestedCall["status"]) {
	if (status === "ok") return <CircleCheck className="size-3 shrink-0 text-emerald-500" />;
	if (status === "error") return <CircleX className="size-3 shrink-0 text-destructive" />;
	return <CircleDashed className="size-3 shrink-0 text-muted-foreground" />;
}

function summarizeNestedCalls(calls: readonly SessionTreeNestedCall[]): string {
	const counts = new Map<string, number>();
	for (const call of calls) counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
	return [...counts.entries()].map(([name, count]) => (count > 1 ? `${name} × ${count}` : name)).join(", ");
}

function ToolStatusIcon({ result, className }: { result?: SessionTreeStep; className?: string }) {
	if (!result) return <CircleDashed className={cn("size-3 shrink-0 text-muted-foreground", className)} />;
	if (result.isError) return <CircleX className={cn("size-3 shrink-0 text-destructive", className)} />;
	return <CircleCheck className={cn("size-3 shrink-0 text-emerald-500", className)} />;
}

export function UsageSummaryGrid({
	usage,
	contextTokens,
	contextDelta,
	llmCallCount,
	toolCallCount,
}: {
	usage?: UsageInfo;
	contextTokens?: number;
	contextDelta?: number;
	llmCallCount?: number;
	toolCallCount?: number;
}) {
	const { t } = useTranslation();
	const hitRate = usage ? cacheHitPercent(usage) : undefined;
	return (
		<div className="grid grid-cols-2 gap-1.5 rounded-lg border bg-muted/20 p-2 font-mono text-[11px] tabular-nums">
			{contextTokens !== undefined && (
				<div>
					<span className="text-muted-foreground">{t("tree.usage.context")}: </span>
					<span>{formatTokens(contextTokens)}</span>
					{contextDelta !== undefined && contextDelta !== 0 && (
						<span
							className={cn(
								"ml-1 text-[10px]",
								contextDelta < 0 ? "text-emerald-600 dark:text-emerald-400" : "text-muted-foreground",
							)}
						>
							{contextDelta > 0 ? `+${formatTokens(contextDelta)}` : `-${formatTokens(Math.abs(contextDelta))}`}
						</span>
					)}
				</div>
			)}
			{usage && (
				<div>
					<span className="text-muted-foreground">{t("tree.usage.cost")}: </span>
					<span>{formatCurrency(usage.costTotal)}</span>
				</div>
			)}
			{llmCallCount !== undefined && llmCallCount > 0 && (
				<div>
					<span className="text-muted-foreground">{t("tree.usage.llmCalls")}: </span>
					<span>{formatNumber(llmCallCount)}</span>
				</div>
			)}
			{toolCallCount !== undefined && toolCallCount > 0 && (
				<div>
					<span className="text-muted-foreground">{t("tree.usage.toolCalls")}: </span>
					<span>{formatNumber(toolCallCount)}</span>
				</div>
			)}
			{usage && (
				<>
					<div>
						<span className="text-muted-foreground">{t("tree.usage.input")}: </span>
						<span>{formatTokens(usage.input)}</span>
					</div>
					<div>
						<span className="text-muted-foreground">{t("tree.usage.output")}: </span>
						<span>{formatTokens(usage.output)}</span>
					</div>
					<div>
						<span className="text-muted-foreground">{t("tree.usage.cacheRead")}: </span>
						<span>
							{formatTokens(usage.cacheRead)}
							{hitRate !== undefined ? ` (${hitRate}%)` : ""}
						</span>
					</div>
					{usage.cacheWrite > 0 && (
						<div>
							<span className="text-muted-foreground">{t("tree.usage.cacheWrite")}: </span>
							<span>{formatTokens(usage.cacheWrite)}</span>
						</div>
					)}
				</>
			)}
		</div>
	);
}

function DetailSection({
	title,
	defaultOpen = false,
	action,
	children,
}: {
	title: ReactNode;
	defaultOpen?: boolean;
	action?: ReactNode;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(defaultOpen);
	return (
		<section className="rounded-lg border">
			<div className="flex items-center justify-between gap-1 px-2.5 py-1.5">
				<button
					type="button"
					aria-expanded={open}
					onClick={() => setOpen((v) => !v)}
					className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[11px] font-medium text-foreground"
				>
					{open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
					<span className="min-w-0 truncate">{title}</span>
				</button>
				{action}
			</div>
			{open && <div className="border-t p-2">{children}</div>}
		</section>
	);
}

/** Labelled block with a copy button: the building block of the step detail views. */
function DetailBlock({
	title,
	copyText,
	meta,
	children,
}: {
	title: ReactNode;
	copyText?: string;
	meta?: ReactNode;
	children: ReactNode;
}) {
	return (
		<section className="space-y-1">
			<div className="flex min-h-6 items-center justify-between gap-2">
				<h3 className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
					{title}
				</h3>
				<div className="flex shrink-0 items-center gap-1.5">
					{meta}
					{copyText !== undefined && <CopyButton text={copyText} />}
				</div>
			</div>
			{children}
		</section>
	);
}

function CodeView({ text, tone, className }: { text: string; tone?: "error"; className?: string }) {
	return (
		<pre
			className={cn(
				"max-h-80 overflow-auto whitespace-pre-wrap break-words rounded-lg border bg-muted/20 p-2.5 font-mono text-[11px] leading-relaxed text-foreground",
				tone === "error" && "border-destructive/30 bg-destructive/5 text-destructive",
				className,
			)}
		>
			{text}
		</pre>
	);
}

function ProseView({ text, className }: { text: string; className?: string }) {
	return (
		<div className={cn("max-h-80 overflow-y-auto rounded-lg border bg-muted/20 p-2.5", className)}>
			<p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">{text}</p>
		</div>
	);
}

function Chip({ children, className, title }: { children: ReactNode; className?: string; title?: string }) {
	return (
		<span
			title={title}
			className={cn(
				"inline-flex max-w-full items-center gap-1 truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground",
				className,
			)}
		>
			{children}
		</span>
	);
}

function MetaRow({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="flex items-center justify-between gap-3">
			<span className="shrink-0 text-muted-foreground">{label}</span>
			<span className="min-w-0 truncate text-right font-mono">{children}</span>
		</div>
	);
}

function BackButton({ onClick, label }: { onClick: () => void; label: string }) {
	return (
		<button
			type="button"
			onClick={onClick}
			className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10"
		>
			<ArrowLeft className="size-3.5" />
			{label}
		</button>
	);
}

/** Steps of a turn: each LLM call with the tool calls it made, and their results, nested under it. */
export function TurnTimeline({
	items,
	onSelectStep,
	onSelectToolCall,
}: {
	items: TurnTimelineItem[];
	onSelectStep: (entryId: string) => void;
	onSelectToolCall: (call: PairedToolCall) => void;
}) {
	const { t } = useTranslation();
	let llmIndex = 0;
	return (
		<div className="space-y-1.5">
			{items.map((item) => {
				if (item.type === "step") {
					const s = item.step;
					return (
						<button
							key={s.entryId}
							type="button"
							onClick={() => onSelectStep(s.entryId)}
							className="flex w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors hover:bg-muted/50"
						>
							<StepKindIcon kind={s.kind} />
							<div className="min-w-0 flex-1">
								<div className="font-medium text-foreground">
									{s.kind === "tool_result" && s.toolNames?.[0] ? (
										<span className="font-mono">{s.toolNames[0]}</span>
									) : (
										stepKindLabel(s.kind, t)
									)}
								</div>
								<p className="truncate text-[11px] text-muted-foreground">{s.preview}</p>
							</div>
						</button>
					);
				}
				llmIndex++;
				const s = item.step;
				// The text the model wrote; without any, the tool rows below already say what it did.
				const showPreview = Boolean(s.fullText) || (!s.thinking && item.calls.length === 0);
				return (
					<div key={s.entryId} className="overflow-hidden rounded-lg border">
						<button
							type="button"
							onClick={() => onSelectStep(s.entryId)}
							className="flex w-full items-start gap-2 px-2.5 py-1.5 text-left transition-colors hover:bg-muted/50"
						>
							<StepKindIcon kind="llm_call" />
							<div className="min-w-0 flex-1">
								<div className="flex items-center justify-between gap-2">
									<span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
										{t("tree.stepKind.llmCall")}
										<span className="font-mono text-[10px] font-normal text-muted-foreground">#{llmIndex}</span>
										{s.isError && <span className="text-[10px] text-destructive">{t("tree.errorBadge")}</span>}
										{s.aborted && (
											<span className="text-[10px] text-amber-600 dark:text-amber-400">{t("tree.abortedBadge")}</span>
										)}
									</span>
									<span className="flex shrink-0 items-center gap-2 font-mono text-[10px] tabular-nums text-muted-foreground">
										{s.durationMs !== undefined && <span>{formatDuration(s.durationMs)}</span>}
										{s.usage?.totalTokens ? <span>{formatTokens(s.usage.totalTokens)}</span> : null}
									</span>
								</div>
								{s.thinking && !s.fullText && (
									<p className="flex items-center gap-1 truncate text-[11px] italic text-muted-foreground">
										<Brain className="size-3 shrink-0" />
										<span className="truncate">{s.thinking.replace(/\s+/g, " ")}</span>
									</p>
								)}
								{showPreview && <p className="truncate text-[11px] text-muted-foreground">{s.preview}</p>}
							</div>
						</button>
						{item.calls.length > 0 && (
							<div className="divide-y border-t bg-muted/15">
								{item.calls.map((pc) => {
									const nested = pc.result?.nestedCalls;
									if (nested && nested.length > 0) {
										const single = nested.length === 1 ? nested[0] : undefined;
										const title = single ? single.name : summarizeNestedCalls(nested);
										const summary = single ? summarizeToolArgs(single.argsJson ?? "") : "";
										return (
											<div key={pc.call.id}>
												<button
													type="button"
													onClick={() => onSelectToolCall(pc)}
													className="flex w-full items-center gap-2 py-1.5 pr-2.5 pl-6 text-left text-[11px] transition-colors hover:bg-muted/60"
												>
													<ToolStatusIcon result={pc.result} />
													<span className="shrink-0 font-mono font-medium text-foreground">{title}</span>
													<span className="shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-[9px] text-muted-foreground">
														{t("tools.via", { name: pc.call.name })}
													</span>
													<span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">{summary}</span>
													{pc.result?.durationMs !== undefined && (
														<span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
															{formatDuration(pc.result.durationMs)}
														</span>
													)}
												</button>
												{nested.length > 1 && (
													<div className="divide-y divide-border/50 border-t border-border/40 bg-muted/10">
														{nested.map((child) => (
															<button
																key={child.id}
																type="button"
																onClick={() => onSelectToolCall(pc)}
																className="flex w-full items-center gap-2 py-1 pr-2.5 pl-10 text-left text-[10px] transition-colors hover:bg-muted/50"
															>
																{nestedStatusIcon(child.status)}
																<span className="shrink-0 font-mono font-medium text-foreground/90">{child.name}</span>
																<span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">
																	{summarizeToolArgs(child.argsJson ?? "")}
																</span>
																{child.durationMs !== undefined && (
																	<span className="shrink-0 font-mono tabular-nums text-muted-foreground">
																		{formatDuration(child.durationMs)}
																	</span>
																)}
															</button>
														))}
													</div>
												)}
											</div>
										);
									}
									const summary = summarizeToolArgs(pc.call.argsJson);
									return (
										<button
											key={pc.call.id}
											type="button"
											onClick={() => onSelectToolCall(pc)}
											className="flex w-full items-center gap-2 py-1.5 pr-2.5 pl-6 text-left text-[11px] transition-colors hover:bg-muted/60"
										>
											<ToolStatusIcon result={pc.result} />
											<span className="shrink-0 font-mono font-medium text-foreground">{pc.call.name}</span>
											<span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">{summary}</span>
											{pc.result?.durationMs !== undefined && (
												<span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
													{formatDuration(pc.result.durationMs)}
												</span>
											)}
										</button>
									);
								})}
							</div>
						)}
					</div>
				);
			})}
		</div>
	);
}

/** Detail of one LLM call: what the model thought, said and asked to call, plus optional in-memory HTTP payload. */
export function LlmCallDetail({
	sessionId,
	step,
	calls,
	onBack,
	onSelectToolCall,
}: {
	sessionId?: string;
	step: SessionTreeStep;
	calls: PairedToolCall[];
	onBack: () => void;
	onSelectToolCall: (call: PairedToolCall) => void;
}) {
	const { t } = useTranslation();
	const getLiveHttpExchange = useApp((s) => s.getLiveHttpExchange);
	const [tab, setTab] = useState<"detail" | "http">("detail");
	const [httpLoading, setHttpLoading] = useState(false);
	const [exchange, setExchange] = useState<LiveHttpExchange | null | undefined>(undefined);

	useEffect(() => {
		if (tab !== "http" || !sessionId || exchange !== undefined) return;
		let cancelled = false;
		setHttpLoading(true);
		void getLiveHttpExchange(sessionId, step.entryId)
			.then((res) => {
				if (!cancelled) setExchange(res);
			})
			.finally(() => {
				if (!cancelled) setHttpLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [tab, sessionId, step.entryId, exchange, getLiveHttpExchange]);

	const text = step.fullText ?? (step.toolCalls?.length ? "" : step.preview);
	return (
		<div className="space-y-3.5">
			<div className="flex items-center justify-between gap-2">
				<BackButton onClick={onBack} label={t("tree.inspector.backToTurn")} />
				{sessionId && (
					<div className="inline-flex rounded-md border bg-muted/30 p-0.5 text-[11px]">
						<button
							type="button"
							onClick={() => setTab("detail")}
							className={cn(
								"rounded px-2 py-0.5 transition-colors",
								tab === "detail" ? "bg-background font-medium text-foreground shadow-xs" : "text-muted-foreground",
							)}
						>
							{t("inspector.http.detailTab")}
						</button>
						<button
							type="button"
							onClick={() => setTab("http")}
							className={cn(
								"inline-flex items-center gap-1 rounded px-2 py-0.5 transition-colors",
								tab === "http" ? "bg-background font-medium text-foreground shadow-xs" : "text-muted-foreground",
							)}
						>
							<span>{t("inspector.http.tab")}</span>
							{step.hasLiveHttp && <span className="size-1.5 rounded-full bg-emerald-500" />}
						</button>
					</div>
				)}
			</div>

			{tab === "http" ? (
				<div className="space-y-3">
					{httpLoading ? (
						<div className="rounded-lg border bg-muted/20 p-4 text-center text-xs text-muted-foreground">
							{t("common.loading")}
						</div>
					) : !exchange ? (
						<div className="rounded-lg border border-dashed bg-muted/20 p-4 text-center text-xs text-muted-foreground">
							<p className="font-medium text-foreground/80">{t("inspector.http.unavailableTitle")}</p>
							<p className="mt-1">{t("inspector.http.unavailableHint")}</p>
						</div>
					) : (
						<>
							<div className="flex flex-wrap items-center gap-1.5">
								{exchange.status !== undefined && (
									<Chip
										className={cn(
											exchange.status >= 400
												? "bg-destructive/15 text-destructive"
												: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
										)}
									>
										HTTP {exchange.status}
									</Chip>
								)}
								<Chip>{relativeTime(exchange.capturedAt)}</Chip>
								{exchange.truncated && (
									<Chip className="bg-amber-500/15 text-amber-700 dark:text-amber-300">
										{t("inspector.http.truncated")}
									</Chip>
								)}
							</div>
							{exchange.responseHeaders && Object.keys(exchange.responseHeaders).length > 0 && (
								<DetailBlock
									title={t("inspector.http.responseHeaders")}
									copyText={JSON.stringify(exchange.responseHeaders, null, 2)}
								>
									<CodeView text={JSON.stringify(exchange.responseHeaders, null, 2)} />
								</DetailBlock>
							)}
							<DetailBlock title={t("inspector.http.requestPayload")} copyText={exchange.payloadJson}>
								<CodeView text={exchange.payloadJson} />
							</DetailBlock>
						</>
					)}
				</div>
			) : (
				<>
					<div className="flex flex-wrap gap-1.5">
						{step.model && <Chip className="text-foreground">{step.model}</Chip>}
						{step.stopReason && (
							<Chip
								title={t("tree.llm.stopReason")}
								className={cn(
									step.isError && "bg-destructive/15 text-destructive",
									step.aborted && "bg-amber-500/15 text-amber-700 dark:text-amber-300",
								)}
							>
								{t("tree.llm.stopReason")}: {step.stopReason}
							</Chip>
						)}
						{step.durationMs !== undefined && (
							<Chip title={t("tree.llm.duration")}>{formatDuration(step.durationMs)}</Chip>
						)}
						{step.label && (
							<Chip className="bg-amber-500/15 font-sans text-amber-700 dark:text-amber-300">{step.label}</Chip>
						)}
					</div>

					{step.usage && <UsageSummaryGrid usage={step.usage} />}

					{step.thinking && (
						<DetailSection
							title={
								<span className="inline-flex items-center gap-1.5">
									<Brain className="size-3.5" />
									{t("tree.llm.thinking")}
								</span>
							}
							action={<CopyButton text={step.thinking} />}
						>
							<p className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words text-[11px] italic leading-relaxed text-muted-foreground">
								{step.thinking}
							</p>
						</DetailSection>
					)}

					{text ? (
						<DetailBlock title={t("tree.llm.output")} copyText={text}>
							{step.isError ? <CodeView text={text} tone="error" /> : <ProseView text={text} />}
						</DetailBlock>
					) : null}

					{calls.length > 0 && (
						<DetailBlock title={t("tree.llm.toolCalls", { count: calls.length })}>
							<div className="divide-y overflow-hidden rounded-lg border">
								{calls.map((pc) => {
									const nested = pc.result?.nestedCalls;
									const title = nested && nested.length > 0 ? summarizeNestedCalls(nested) : pc.call.name;
									return (
										<button
											key={pc.call.id}
											type="button"
											onClick={() => onSelectToolCall(pc)}
											className="block w-full px-2.5 py-2 text-left transition-colors hover:bg-muted/50"
										>
											<div className="flex items-center gap-2">
												<ToolStatusIcon result={pc.result} />
												<span className="font-mono text-[11px] font-medium text-foreground">{title}</span>
												{nested && nested.length > 0 && (
													<span className="rounded bg-muted px-1 py-0.5 font-mono text-[9px] text-muted-foreground">
														{t("tools.via", { name: pc.call.name })}
													</span>
												)}
												<span className="ml-auto flex items-center gap-1 text-[10px] text-muted-foreground">
													{pc.result?.durationMs !== undefined && (
														<span className="font-mono tabular-nums">{formatDuration(pc.result.durationMs)}</span>
													)}
													<ChevronRight className="size-3" />
												</span>
											</div>
											<pre className="mt-1 line-clamp-3 whitespace-pre-wrap break-all pl-5 font-mono text-[10px] leading-relaxed text-muted-foreground">
												{pc.call.argsJson === "{}" ? t("tree.toolCall.noArgs") : pc.call.argsJson}
											</pre>
										</button>
									);
								})}
							</div>
						</DetailBlock>
					)}

					<div className="space-y-1 rounded-lg border p-2.5 text-[11px]">
						<MetaRow label={t("tree.meta.entryId")}>{step.entryId}</MetaRow>
						<MetaRow label={t("tree.meta.time")}>{new Date(step.timestamp).toLocaleString()}</MetaRow>
					</div>
				</>
			)}
		</div>
	);
}

/** The tool's definition as currently registered (it may have changed since this call). */
function useToolDefinition(name: string): AvailableToolInfo | undefined {
	return useApp((s) => s.availableTools.find((tool) => tool.name === name));
}

function NestedCallsList({ calls }: { calls: SessionTreeNestedCall[] }) {
	const { t } = useTranslation();
	return (
		<div className="divide-y overflow-hidden rounded-lg border">
			{calls.map((nc) => (
				<NestedCallRow key={nc.id} call={nc} />
			))}
			{calls.length === 0 && <p className="p-2 text-muted-foreground">{t("tree.toolCall.noNested")}</p>}
		</div>
	);
}

function NestedCallRow({ call }: { call: SessionTreeNestedCall }) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);
	const canOpen = Boolean(call.argsJson || call.error);
	return (
		<div className="text-[11px]">
			<button
				type="button"
				disabled={!canOpen}
				onClick={() => setOpen((v) => !v)}
				className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left enabled:hover:bg-muted/50"
			>
				{call.status === "ok" ? (
					<CircleCheck className="size-3 shrink-0 text-emerald-500" />
				) : call.status === "error" ? (
					<CircleX className="size-3 shrink-0 text-destructive" />
				) : (
					<CircleDashed className="size-3 shrink-0 text-amber-500" />
				)}
				<span className="shrink-0 font-mono font-medium">{call.name}</span>
				<span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">
					{call.argsJson
						? summarizeToolArgs(call.argsJson)
						: call.argsBytes !== undefined
							? t("tree.toolCall.argsOmitted", { size: formatNumber(call.argsBytes) })
							: ""}
				</span>
				{call.durationMs !== undefined && (
					<span className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
						{formatDuration(call.durationMs)}
					</span>
				)}
			</button>
			{open && (
				<div className="space-y-1.5 px-2.5 pb-2">
					{call.argsJson && <CodeView text={call.argsJson} className="max-h-48 text-[10px]" />}
					{call.error && <CodeView text={call.error} tone="error" className="max-h-48 text-[10px]" />}
				</div>
			)}
		</div>
	);
}

/** Detail of one tool call: the tool's definition, the arguments the model sent, and what came back. */
export function ToolCallDetail({
	paired,
	onBack,
	onSelectLlm,
}: {
	paired: PairedToolCall;
	onBack: () => void;
	onSelectLlm: () => void;
}) {
	const { t } = useTranslation();
	const { call, result, llmStep } = paired;
	const def = useToolDefinition(call.name);
	const resultText = result ? (result.fullText ?? "") : undefined;

	return (
		<div className="space-y-3.5">
			<div className="flex items-center justify-between gap-2">
				<BackButton onClick={onBack} label={t("tree.inspector.backToTurn")} />
				<button
					type="button"
					onClick={onSelectLlm}
					className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10"
				>
					<GitCommitHorizontal className="size-3.5" />
					{t("tree.toolCall.openLlmCall")}
				</button>
			</div>

			<div className="flex flex-wrap items-center gap-1.5">
				<span className="inline-flex items-center gap-1.5 font-mono text-sm font-medium text-foreground">
					<Wrench className="size-3.5 text-amber-500" />
					{call.name}
				</span>
				{call.namespace && <Chip>{call.namespace}</Chip>}
				<Chip
					className={cn(
						!result && "text-muted-foreground",
						result?.isError && "bg-destructive/15 text-destructive",
						result && !result.isError && "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
					)}
				>
					<ToolStatusIcon result={result} className="size-2.5" />
					{!result ? t("tree.toolCall.noResult") : result.isError ? t("tree.toolCall.failed") : t("tree.toolCall.ok")}
				</Chip>
				{result?.durationMs !== undefined && (
					<Chip title={t("tree.toolCall.duration")}>{formatDuration(result.durationMs)}</Chip>
				)}
			</div>

			{/* What the model was told about this tool. */}
			<DetailSection
				defaultOpen
				title={
					<span className="inline-flex items-center gap-1.5">
						{t("tree.toolCall.definition")}
						{def && <span className="font-normal text-muted-foreground">· {t("tree.toolCall.fromRegistry")}</span>}
					</span>
				}
				action={def?.description ? <CopyButton text={def.description} /> : undefined}
			>
				{def ? (
					<div className="space-y-2">
						{def.description ? (
							<p className="max-h-56 overflow-y-auto whitespace-pre-wrap break-words text-[11px] leading-relaxed text-foreground">
								{def.description}
							</p>
						) : (
							<p className="text-[11px] text-muted-foreground">{t("tree.toolCall.noDescription")}</p>
						)}
						{def.parametersJson && (
							<DetailSection title={t("tree.toolCall.schema")} action={<CopyButton text={def.parametersJson} />}>
								<CodeView text={def.parametersJson} className="max-h-64 border-0 bg-transparent p-0 text-[10px]" />
							</DetailSection>
						)}
						{def.sourcePath && (
							<p className="truncate font-mono text-[10px] text-muted-foreground" title={def.sourcePath}>
								{t("tree.toolCall.registeredBy")}: {def.sourcePath}
							</p>
						)}
						<p className="text-[10px] text-muted-foreground">{t("tree.toolCall.registryHint")}</p>
					</div>
				) : (
					<p className="text-[11px] text-muted-foreground">{t("tree.toolCall.definitionUnavailable")}</p>
				)}
			</DetailSection>

			<DetailBlock title={t("tree.toolCall.arguments")} copyText={call.argsJson}>
				{call.argsError && <CodeView text={call.argsError} tone="error" className="mb-1.5" />}
				<CodeView text={call.argsJson === "{}" ? t("tree.toolCall.noArgs") : call.argsJson} />
			</DetailBlock>

			{result ? (
				<DetailBlock
					title={t("tree.toolCall.result")}
					copyText={resultText}
					meta={
						result.imageCount ? (
							<Chip>
								<ImageIcon className="size-2.5" />
								{t("tree.toolCall.images", { count: result.imageCount })}
							</Chip>
						) : undefined
					}
				>
					<CodeView
						text={resultText || result.preview}
						tone={result.isError ? "error" : undefined}
						className="max-h-96"
					/>
				</DetailBlock>
			) : (
				<div className="rounded-lg border border-dashed bg-muted/20 p-2.5 text-[11px] text-muted-foreground">
					{t("tree.toolCall.noResultHint")}
				</div>
			)}

			{result?.detailsJson && (
				<DetailSection title={t("tree.toolCall.details")} action={<CopyButton text={result.detailsJson} />}>
					<p className="mb-1.5 text-[10px] text-muted-foreground">{t("tree.toolCall.detailsHint")}</p>
					<CodeView text={result.detailsJson} className="max-h-72 text-[10px]" />
				</DetailSection>
			)}

			{result?.nestedCalls && result.nestedCalls.length > 0 && (
				<DetailBlock title={t("tree.toolCall.nested", { count: result.nestedCalls.length })}>
					<NestedCallsList calls={result.nestedCalls} />
				</DetailBlock>
			)}

			<div className="space-y-1 rounded-lg border p-2.5 text-[11px]">
				<MetaRow label={t("tree.meta.toolCallId")}>{call.id}</MetaRow>
				<MetaRow label={t("tree.meta.llmEntryId")}>{llmStep.entryId}</MetaRow>
				{result && <MetaRow label={t("tree.meta.resultEntryId")}>{result.entryId}</MetaRow>}
				{result && <MetaRow label={t("tree.meta.time")}>{new Date(result.timestamp).toLocaleString()}</MetaRow>}
			</div>
		</div>
	);
}
