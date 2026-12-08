import type { ToolCallState, ToolDisplay } from "@argon/shared";
import { ChevronRight, Code2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Collapse } from "@/components/Collapse";
import { DiffStat } from "@/components/DiffView";
import { OpenFileButton } from "@/components/FileLink";
import { CallIcon, type CallState, useCountLabels, useToolVerb } from "@/components/ToolSummary";
import { basename, dirname, formatDuration } from "@/lib/format";
import { flattenCalls, summarize } from "@/lib/turns";
import { cn } from "@/lib/utils";
import { childToolsOf, displayFor, rendererFor, type ToolView } from "@/tools";

export interface ToolCallProps {
	toolCallId: string;
	name: string;
	args: unknown;
	argsText?: string;
	display?: ToolDisplay;
	source?: string;
	tool: ToolCallState | undefined;
	/** The row's tool states, including nested calls (looked up by parent id). */
	tools?: Record<string, ToolCallState>;
	awaitingApproval?: boolean;
	/** Rendered inside another call or a group. */
	nested?: boolean;
}

function buildView(props: ToolCallProps, renderChildren: () => React.ReactNode, children: ToolCallState[]): ToolView {
	const args = props.tool?.args ?? props.args;
	return {
		toolCallId: props.toolCallId,
		name: props.name,
		source: props.source,
		display: displayFor(props.name, args, props.display ?? props.tool?.display, props.argsText),
		args,
		tool: props.tool,
		children,
		renderChildren,
	};
}

/**
 * Whether a call stands as its own framed card: calls waiting for approval and tools with inline views
 * (images, search, subagents). Everything else is a one-line row; full detail lives in the session tree.
 */
export function isCardCall(
	props: Pick<ToolCallProps, "name" | "args" | "argsText" | "source" | "display" | "awaitingApproval">,
): boolean {
	const resolved = displayFor(props.name, props.args, props.display, props.argsText);
	if (props.awaitingApproval) return true;
	// Shell's inline view is only a live tail while it runs; the row shows it without becoming a card.
	if (resolved.kind === "shell") return false;
	const view = { name: props.name, source: props.source, display: resolved } as ToolView;
	return Boolean(rendererFor(view).Inline);
}

export function callState(tool: ToolCallState | undefined, awaitingApproval?: boolean): CallState {
	return awaitingApproval ? "approval" : (tool?.status ?? "pending");
}

function hasExpandableBody(view: ToolView): boolean {
	const { tool, display, children, args } = view;
	if (
		tool?.output ||
		tool?.imageCount ||
		children.length > 0 ||
		tool?.extensionView?.call?.length ||
		tool?.extensionView?.result?.length
	) {
		return true;
	}
	switch (display.kind) {
		case "file_read":
		case "search":
		case "subagent":
			return false;
		case "shell":
			return Boolean(display.command);
		case "script":
			return Boolean(display.source);
		default:
			return Boolean(tool?.diffs?.length) || args !== undefined;
	}
}

function readRangeLabel(offset: number | undefined, limit: number | undefined): string | undefined {
	if (offset === undefined && limit === undefined) return undefined;
	const start = Math.max(1, offset ?? 1);
	if (!Number.isInteger(start) || (limit !== undefined && (!Number.isInteger(limit) || limit < 1))) return undefined;
	return limit !== undefined ? `L${start}–${start + limit - 1}` : `L${start}+`;
}

function HeaderTarget({
	view,
	active,
	card,
	summary,
}: {
	view: ToolView;
	active: boolean;
	card: boolean;
	summary: string;
}) {
	const { t } = useTranslation();
	const verb = useToolVerb();
	const { display, name, children } = view;
	const actionLabel = verb(display, name, active);

	switch (display.kind) {
		case "shell": {
			const cmdLine = (display.command.split(/\r\n?|\n/, 1)[0] ?? "").trim();
			if (!cmdLine) {
				return <span className="min-w-0 flex-1 truncate text-muted-foreground">{actionLabel}…</span>;
			}
			return (
				<>
					<span className="shrink-0 select-none font-mono fs-code text-muted-foreground">$</span>
					<span className="min-w-0 flex-1 truncate font-mono fs-code text-foreground/90">{cmdLine}</span>
				</>
			);
		}
		case "file_read": {
			const range = readRangeLabel(display.offset, display.limit);
			const dir = display.path ? dirname(display.path) : "";
			return (
				<>
					<span className="shrink-0 text-muted-foreground">{actionLabel}</span>
					{display.path ? (
						<>
							<span className="shrink-0 font-mono fs-code font-medium text-foreground/90">
								{basename(display.path)}
							</span>
							{range && (
								<span className="shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-[0.82em] leading-none text-muted-foreground">
									{range}
								</span>
							)}
							{dir && dir !== "." ? (
								<span className="min-w-0 flex-1 truncate font-mono text-[0.9em] text-muted-foreground/70">{dir}</span>
							) : (
								<span className="flex-1" />
							)}
						</>
					) : (
						<span className="flex-1" />
					)}
				</>
			);
		}
		case "search": {
			if (display.mode === "list") {
				return (
					<>
						<span className="shrink-0 text-muted-foreground">{actionLabel}</span>
						<span className="min-w-0 flex-1 truncate font-mono fs-code text-foreground/85">{display.path || "."}</span>
					</>
				);
			}
			return (
				<>
					<span className="shrink-0 text-muted-foreground">{actionLabel}</span>
					{display.pattern && (
						<code className="max-w-[55%] shrink truncate rounded bg-muted/80 px-1.5 py-0.5 font-mono fs-code leading-none text-foreground/90">
							{display.pattern}
						</code>
					)}
					{display.path ? (
						<span className="min-w-0 flex-1 truncate font-mono text-[0.9em] text-muted-foreground/75">
							{display.path}
						</span>
					) : (
						<span className="flex-1" />
					)}
				</>
			);
		}
		case "file_change": {
			if (display.files.length === 1) {
				const file = display.files[0]!;
				const dir = dirname(file.path);
				return (
					<>
						<span className="shrink-0 font-medium">{actionLabel}</span>
						<span className="shrink-0 font-mono fs-code font-medium text-foreground">{basename(file.path)}</span>
						{file.movePath && (
							<span className="shrink-0 font-mono fs-code text-muted-foreground">→ {basename(file.movePath)}</span>
						)}
						{dir && dir !== "." ? (
							<span className="min-w-0 flex-1 truncate font-mono text-[0.9em] text-muted-foreground/75">{dir}</span>
						) : (
							<span className="flex-1" />
						)}
					</>
				);
			}
			if (display.files.length > 1) {
				const shown = display.files
					.slice(0, 3)
					.map((f) => basename(f.path))
					.join(", ");
				const more = display.files.length > 3 ? ` +${display.files.length - 3}` : "";
				return (
					<>
						<span className="shrink-0 font-medium">{actionLabel}</span>
						<span className="shrink-0 text-[0.92em] text-muted-foreground">
							{t("tools.filesCount", { count: display.files.length })}
						</span>
						<span className="min-w-0 flex-1 truncate font-mono fs-code text-foreground/85">
							{shown}
							{more}
						</span>
					</>
				);
			}
			return (
				<>
					<span className="shrink-0 font-medium">{actionLabel}</span>
					<span className="flex-1" />
				</>
			);
		}
		default: {
			const proseSummary =
				(display.kind === "script" && children.length > 0) ||
				display.kind === "subagent" ||
				name === "web_run" ||
				name === "web_search" ||
				name === "url_context" ||
				name === "codex_imagegen";
			return (
				<>
					<span className={cn("shrink-0", card ? "font-medium" : "text-muted-foreground")}>{actionLabel}</span>
					<span className={cn("min-w-0 flex-1 truncate text-muted-foreground", !proseSummary && "font-mono fs-code")}>
						{summary}
					</span>
				</>
			);
		}
	}
}

export function ToolCallCard(props: ToolCallProps) {
	const { t } = useTranslation();
	const countLabels = useCountLabels();
	const { toolCallId, tool, tools, awaitingApproval, nested = false } = props;
	const [openState, setOpen] = useState<boolean>();
	const status = tool?.status ?? "pending";
	const diffs = tool?.diffs?.length ? tool.diffs : undefined;
	const children = tools ? childToolsOf(tools, toolCallId) : [];
	const renderChildren = () =>
		children.length > 0 ? (
			<div className="space-y-1">
				{children.map((child) => (
					<ToolCallCard
						key={child.toolCallId}
						toolCallId={child.toolCallId}
						name={child.name}
						args={child.args}
						display={child.display}
						source={child.source}
						tool={child}
						tools={tools}
						nested
					/>
				))}
			</div>
		) : null;
	const view = buildView(props, renderChildren, children);
	const renderer = rendererFor(view);
	const card = isCardCall({ ...props, display: view.display });
	// Only small diffs start expanded, like a code review; everything else stays one line until asked.
	const diffLines = diffs?.reduce((sum, file) => sum + file.diff.split("\n").length, 0);
	const defaultExpanded =
		(view.display.kind === "file_change" || card) &&
		diffLines !== undefined &&
		diffLines <= SMALL_DIFF_LINES &&
		status !== "blocked";
	const open = openState ?? defaultExpanded;
	const summary =
		children.length > 0 && view.display.kind === "script"
			? countLabels(summarize(flattenCalls(children, tools ?? {}))).join(" · ")
			: (renderer.summary?.(view) ?? view.display.summary ?? "");
	const hasDetails = hasExpandableBody(view);
	const state = callState(tool, awaitingApproval);
	const active = state === "pending" || state === "running";

	if (children.length > 0 && !awaitingApproval) {
		return (
			<div className={cn(!nested && "my-0.5")}>
				{children.map((child) => (
					<ToolCallCard
						key={child.toolCallId}
						toolCallId={child.toolCallId}
						name={child.name}
						args={child.args}
						display={child.display}
						source={child.source}
						tool={child}
						tools={tools}
						nested={nested}
					/>
				))}
				<div className="flex items-center">
					<button
						type="button"
						onClick={() => setOpen(!open)}
						aria-expanded={open}
						className="argon-process group/via -mx-1.5 inline-flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-[0.82em] text-muted-foreground/65 transition-colors hover:bg-muted/45 hover:text-foreground"
					>
						<Code2 className="size-3 shrink-0" />
						<span className="truncate">{t("tools.viaAbove", { count: children.length, name: props.name })}</span>
						{tool?.durationMs !== undefined && status !== "running" && (
							<span className="tabular-nums opacity-75">· {formatDuration(tool.durationMs)}</span>
						)}
						{status === "error" && <span className="text-destructive">· {t("tools.commandFailed")}</span>}
						<ChevronRight
							className={cn(
								"size-3 shrink-0 transition-transform",
								open ? "rotate-90" : "opacity-0 group-hover/via:opacity-100",
							)}
						/>
					</button>
				</div>
				<Collapse open={open}>
					<div className="mt-1 mb-1.5 space-y-2 rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
						{/* The children are already listed above; the panel shows only the script and its output. */}
						<renderer.Body view={{ ...view, renderChildren: () => null }} />
					</div>
				</Collapse>
			</div>
		);
	}

	const fileTarget = primaryFile(view.display);
	const toggle = (
		<button
			type="button"
			disabled={!hasDetails}
			aria-expanded={hasDetails ? open : undefined}
			onClick={() => hasDetails && setOpen(!open)}
			className={cn(
				"group/tool flex w-full min-w-0 items-center gap-2 text-left leading-normal transition-colors",
				card
					? cn("px-3 py-1.5", hasDetails && "hover:bg-muted/45")
					: cn(
							"argon-process -mx-1.5 rounded-md px-1.5 py-0.5 text-[0.9em] text-muted-foreground",
							hasDetails && "hover:bg-muted/45 hover:text-foreground",
						),
			)}
		>
			<CallIcon state={state} display={view.display} name={props.name} />
			<HeaderTarget view={view} active={active} card={card} summary={summary} />
			{diffs && <DiffStat diffs={diffs} />}
			{view.display.kind === "shell" && status === "error" && (
				<span className="shrink-0 text-xs font-medium text-destructive">{t("tools.commandFailed")}</span>
			)}
			{awaitingApproval && (
				<span className="shrink-0 text-[0.9em] text-amber-600 dark:text-amber-400">{t("tools.waitingApproval")}</span>
			)}
			{tool?.durationMs !== undefined && status !== "running" && (
				<span className="shrink-0 text-[0.88em] tabular-nums text-muted-foreground/70">
					{formatDuration(tool.durationMs)}
				</span>
			)}
			{hasDetails && (
				<ChevronRight
					className={cn(
						"size-3.5 shrink-0 text-muted-foreground transition-transform",
						open && "rotate-90",
						!card && !open && "opacity-0 group-hover/tool:opacity-100",
					)}
				/>
			)}
		</button>
	);
	// The file button sits beside the toggle (a button cannot nest in a button).
	const header = fileTarget ? (
		<div className="group/file flex min-w-0 items-center">
			{toggle}
			<OpenFileButton
				target={fileTarget}
				diffs={diffs}
				className={cn("opacity-0 group-hover/file:opacity-100 focus-visible:opacity-100", card ? "mr-1.5" : "ml-1")}
			/>
		</div>
	) : (
		toggle
	);
	const body = (
		<Collapse open={open && hasDetails}>
			<div
				className={cn(
					"space-y-2",
					card
						? "border-t border-border/60 bg-muted/20 px-3 py-2"
						: "mt-1 mb-1.5 rounded-lg border border-border/60 bg-muted/20 px-3 py-2",
				)}
			>
				<renderer.Body view={view} />
				{!renderer.placesChildren && renderChildren()}
			</div>
		</Collapse>
	);

	const errorLine = !open && !card && status === "error" ? lastLine(tool?.output) : undefined;
	if (!card)
		return (
			<div className={cn(!nested && "my-0.5")}>
				{header}
				{renderer.Inline && (
					<div className="mt-1 overflow-hidden rounded-lg border border-border/60 empty:hidden [&>pre]:border-t-0">
						<renderer.Inline view={view} open={open} />
					</div>
				)}
				{errorLine && <div className="truncate pl-5.5 font-mono text-[0.82em] text-destructive/90">{errorLine}</div>}
				{body}
			</div>
		);
	return (
		<div
			className={cn(
				"overflow-hidden text-[0.9em]",
				nested
					? "my-1 rounded-lg border border-border/60 bg-background/60"
					: "my-1.5 rounded-xl border border-border/70 bg-card/85",
				status === "error" && "border-destructive/35",
			)}
		>
			{header}
			{renderer.Inline && <renderer.Inline view={view} open={open} />}
			{body}
		</div>
	);
}

const SMALL_DIFF_LINES = 16;

/** The last non-empty line of a failed call's output: usually the error itself. */
function lastLine(output: string | undefined): string | undefined {
	if (!output) return undefined;
	// Skip the shell's trailing "exited with code N": the line before it says what went wrong.
	const lines = output
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line && !/exited with code \d+/i.test(line));
	return lines.at(-1);
}

/** The one file a read or single-file change is about. */
function primaryFile(display: ToolDisplay): string | undefined {
	if (display.kind === "file_read") {
		if (!display.path) return undefined;
		return display.offset !== undefined && display.summary ? display.summary : display.path;
	}
	if (display.kind === "file_change" && display.files.length === 1) {
		const file = display.files[0];
		return file?.op === "delete" || !file?.path ? undefined : (file.movePath ?? file.path);
	}
	return undefined;
}
