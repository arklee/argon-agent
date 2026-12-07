import type { ToolCallState } from "@argon/shared";
import { ChevronRight, FolderSearch } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Collapse } from "@/components/Collapse";
import { callState, isCardCall, ToolCallCard } from "@/components/ToolCallCard";
import { CallIcon, useCountLabels, useToolVerb } from "@/components/ToolSummary";
import { basename } from "@/lib/format";
import { categoryOf, flattenCalls, summarize, type ToolCallBlock } from "@/lib/turns";
import { cn } from "@/lib/utils";
import { childToolsOf, displayFor } from "@/tools";

type Part = { type: "single"; call: ToolCallBlock } | { type: "group"; calls: ToolCallBlock[] };

const EXPLORE_GROUP_MIN = 2;

function isExploration(call: ToolCallBlock, tools: Record<string, ToolCallState>): boolean {
	const tool = tools[call.toolCallId];
	const category = categoryOf(
		displayFor(call.name, tool?.args ?? call.args, call.display ?? tool?.display, call.argsText),
	);
	return category === "read" || category === "search" || category === "list";
}

/** Reads, searches and listings in a row fold into one scannable line; every other call stands alone. */
function partition(
	calls: readonly ToolCallBlock[],
	pending: ReadonlySet<string>,
	tools: Record<string, ToolCallState>,
): Part[] {
	const parts: Part[] = [];
	let run: ToolCallBlock[] = [];
	const flush = () => {
		if (run.length < EXPLORE_GROUP_MIN) {
			for (const call of run) parts.push({ type: "single", call });
		} else {
			parts.push({ type: "group", calls: run });
		}
		run = [];
	};
	for (const call of calls) {
		const isContainer = childToolsOf(tools, call.toolCallId).length > 0;
		if (
			isContainer ||
			!isExploration(call, tools) ||
			isCardCall({ ...call, awaitingApproval: pending.has(call.toolCallId) })
		) {
			flush();
			parts.push({ type: "single", call });
		} else run.push(call);
	}
	flush();
	return parts;
}

function Call({
	call,
	tools,
	pending,
	nested,
}: {
	call: ToolCallBlock;
	tools: Record<string, ToolCallState>;
	pending: ReadonlySet<string>;
	nested?: boolean;
}) {
	return (
		<ToolCallCard
			toolCallId={call.toolCallId}
			name={call.name}
			display={call.display}
			source={call.source}
			args={call.args}
			argsText={call.argsText}
			tool={tools[call.toolCallId]}
			tools={tools}
			awaitingApproval={pending.has(call.toolCallId)}
			nested={nested}
		/>
	);
}

/** Unique short targets (filenames or search patterns) for a group's preview hint. */
function groupTargetsPreview(calls: readonly ToolCallBlock[], tools: Record<string, ToolCallState>): string {
	const seen = new Set<string>();
	for (const call of calls) {
		const tool = tools[call.toolCallId];
		const display = displayFor(call.name, tool?.args ?? call.args, call.display ?? tool?.display, call.argsText);
		let label = "";
		if (display.kind === "file_read" && display.path) label = basename(display.path);
		else if (display.kind === "search") {
			label = display.mode === "list" ? basename(display.path || ".") : (display.pattern ?? "");
		} else if (display.summary) {
			label = display.summary;
		}
		if (label && !seen.has(label)) {
			seen.add(label);
			if (seen.size >= 4) break;
		}
	}
	if (seen.size === 0) return "";
	const items = [...seen];
	return items.length > 3 ? `${items.slice(0, 3).join(", ")}…` : items.join(", ");
}

function activeTargetLabel(call: ToolCallBlock, tools: Record<string, ToolCallState>): string {
	const tool = tools[call.toolCallId];
	const display = displayFor(call.name, tool?.args ?? call.args, call.display ?? tool?.display, call.argsText);
	if (display.kind === "file_read" && display.path) return basename(display.path);
	if (display.kind === "search") return display.pattern || display.path || "";
	return display.summary ?? "";
}

function ToolGroup({
	calls,
	tools,
	pending,
}: {
	calls: ToolCallBlock[];
	tools: Record<string, ToolCallState>;
	pending: ReadonlySet<string>;
}) {
	const { t } = useTranslation();
	const countLabels = useCountLabels();
	const verb = useToolVerb();
	const [open, setOpen] = useState(false);
	const states = calls.map((call) => callState(tools[call.toolCallId], pending.has(call.toolCallId)));
	const active = calls.findLast((_, i) => states[i] === "running" || states[i] === "pending");
	const failed = states.filter((s) => s === "error" || s === "blocked").length;
	const labels = countLabels(summarize(flattenCalls(calls, tools)));
	const activeDisplay =
		active &&
		displayFor(
			active.name,
			tools[active.toolCallId]?.args ?? active.args,
			active.display ?? tools[active.toolCallId]?.display,
			active.argsText,
		);
	const preview = !active && !open ? groupTargetsPreview(calls, tools) : "";
	return (
		<div className="my-0.5">
			<button
				type="button"
				onClick={() => setOpen(!open)}
				className="-mx-1.5 group/tool flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-[0.9em] text-muted-foreground transition-colors hover:bg-muted/45 hover:text-foreground"
			>
				{active ? (
					<CallIcon state="running" />
				) : failed ? (
					<CallIcon state="error" />
				) : (
					<FolderSearch className="size-3.5 shrink-0" />
				)}
				<span className="shrink-0">{labels.join(" · ")}</span>
				{active && activeDisplay ? (
					<span className="min-w-0 flex-1 truncate font-mono fs-code text-muted-foreground/80">
						{verb(activeDisplay, active.name, true)} {activeTargetLabel(active, tools)}
					</span>
				) : preview ? (
					<span className="min-w-0 flex-1 truncate font-mono fs-code text-muted-foreground/70">{preview}</span>
				) : (
					<span className="flex-1" />
				)}
				{!active && failed > 0 && (
					<span className="shrink-0 text-[0.9em] text-destructive">{t("tools.failedCount", { count: failed })}</span>
				)}
				<ChevronRight
					className={cn(
						"size-3.5 shrink-0 transition-transform",
						open ? "rotate-90" : "opacity-0 group-hover/tool:opacity-100",
					)}
				/>
			</button>
			<Collapse open={open} className="mt-1 ml-1.5 border-l border-border/75 pl-3">
				{calls.map((call) => (
					<Call key={call.toolCallId} call={call} tools={tools} pending={pending} nested />
				))}
			</Collapse>
		</div>
	);
}

/** A run of consecutive tool calls in a turn's process. */
export function ToolRun({
	calls,
	tools,
	pendingApprovals,
}: {
	calls: ToolCallBlock[];
	tools: Record<string, ToolCallState>;
	pendingApprovals: ReadonlySet<string>;
}) {
	return (
		<div>
			{partition(calls, pendingApprovals, tools).map((part) =>
				part.type === "single" ? (
					<Call key={part.call.toolCallId} call={part.call} tools={tools} pending={pendingApprovals} />
				) : (
					<ToolGroup key={part.calls[0]?.toolCallId} calls={part.calls} tools={tools} pending={pendingApprovals} />
				),
			)}
		</div>
	);
}
