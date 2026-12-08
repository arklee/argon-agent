import type { ToolCallState, ToolDisplay } from "@argon/shared";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Collapse } from "@/components/Collapse";
import { DiffStat } from "@/components/DiffView";
import { OpenFileButton } from "@/components/FileLink";
import { CallIcon, type CallState, useToolVerb } from "@/components/ToolSummary";
import { basename, dirname, formatDuration } from "@/lib/format";
import type { CallRef } from "@/lib/transcript/types";
import { cn } from "@/lib/utils";
import { rendererFor, type ToolView } from "@/tools";

export interface ToolCallProps {
	call: CallRef;
	tool: ToolCallState | undefined;
	/** Stands as a framed card with its inline view (decisions D45: pinned calls). */
	pinned?: boolean;
	awaitingApproval?: boolean;
}

function buildView({ call, tool }: ToolCallProps): ToolView {
	return {
		toolCallId: call.toolCallId,
		name: call.name,
		source: call.source,
		display: call.display,
		args: tool?.args ?? call.args,
		tool,
		// Calls a script made are listed as steps of their own (decisions D45), never nested here.
		children: [],
		renderChildren: () => null,
	};
}

/**
 * Whether a call must stay in view as its own card: tools with an inline view (images, search sources,
 * subagents). Shell's inline view is only a live tail while it runs, so it stays a row.
 */
export function isPinnedCall(call: CallRef): boolean {
	if (call.display.kind === "shell") return false;
	const view = { name: call.name, source: call.source, display: call.display } as ToolView;
	return Boolean(rendererFor(view).Inline);
}

export function callState(tool: ToolCallState | undefined, awaitingApproval?: boolean): CallState {
	return awaitingApproval ? "approval" : (tool?.status ?? "pending");
}

function hasExpandableBody(view: ToolView): boolean {
	const { tool, display, args } = view;
	if (tool?.output || tool?.imageCount || tool?.extensionView?.call?.length || tool?.extensionView?.result?.length) {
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
	const { display, name } = view;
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
	const { tool, awaitingApproval, pinned: card = false } = props;
	const [openState, setOpen] = useState<boolean>();
	const status = tool?.status ?? "pending";
	const diffs = tool?.diffs?.length ? tool.diffs : undefined;
	const view = buildView(props);
	const renderer = rendererFor(view);
	// Only small diffs start expanded, like a code review; everything else stays one line until asked.
	const diffLines = diffs?.reduce((sum, file) => sum + file.diff.split("\n").length, 0);
	const defaultExpanded =
		(view.display.kind === "file_change" || card) &&
		diffLines !== undefined &&
		diffLines <= SMALL_DIFF_LINES &&
		status !== "blocked";
	const open = openState ?? defaultExpanded;
	const summary = renderer.summary?.(view) ?? view.display.summary ?? "";
	const hasDetails = hasExpandableBody(view);
	const state = callState(tool, awaitingApproval);
	const active = state === "pending" || state === "running";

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
			<CallIcon state={state} display={view.display} name={view.name} />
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
			</div>
		</Collapse>
	);

	const errorLine = !open && !card && status === "error" ? lastLine(tool?.output) : undefined;
	if (!card)
		return (
			<div>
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
				"rounded-xl border border-border/70 bg-card/85",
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
