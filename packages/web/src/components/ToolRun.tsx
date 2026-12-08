/**
 * A run of consecutive tool calls in a turn's process, in two levels: one summary line ("Edited a file,
 * read files, ran commands") that opens into one row per call. Calls that must be seen (waiting for
 * approval, tools with an inline view such as images or subagents) stand outside the fold and split it.
 * Thoughts between the calls fold with them. A script (codemode) is not a step of its own: the calls it made are counted and listed in its place.
 */

import type { ToolCallState, ToolDisplay } from "@argon/shared";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Collapse } from "@/components/Collapse";
import { ThinkingBlock } from "@/components/ThinkingBlock";
import { callState, isCardCall, ToolCallCard } from "@/components/ToolCallCard";
import { CallIcon, useToolVerb } from "@/components/ToolSummary";
import { basename } from "@/lib/format";
import {
	type CategoryCount,
	categoryOf,
	flattenCalls,
	summarize,
	type ThinkingStep,
	type ToolCallBlock,
	type ToolCategory,
	type ToolLike,
	type ToolStep,
} from "@/lib/turns";
import { cn } from "@/lib/utils";
import { displayFor } from "@/tools";

type Tools = Record<string, ToolCallState>;
type Part =
	| { type: "call"; call: ToolCallBlock }
	| { type: "thinking"; step: ThinkingStep }
	| { type: "group"; steps: ToolStep[] };

function resolvedDisplay(call: ToolLike & { args?: unknown; argsText?: string }, tools: Tools): ToolDisplay {
	const tool = tools[call.toolCallId];
	return displayFor(call.name, tool?.args ?? call.args, call.display ?? tool?.display, call.argsText);
}

const callsOf = (steps: readonly ToolStep[]) => steps.flatMap((step) => (step.type === "call" ? [step.call] : []));

/**
 * Calls that must stay in view stand alone; the rest fold together with the thoughts between them. A run
 * of one step is shown as it is (a lone script that made several calls counts as several); a run of
 * thoughts with no call shows them as thoughts.
 */
function partition(steps: readonly ToolStep[], pending: ReadonlySet<string>, tools: Tools): Part[] {
	const parts: Part[] = [];
	let run: ToolStep[] = [];
	const flush = () => {
		const calls = flattenCalls(callsOf(run), tools).length;
		const thoughts = run.length - callsOf(run).length;
		if (calls > 0 && calls + thoughts > 1) parts.push({ type: "group", steps: run });
		else for (const step of run) parts.push(step.type === "call" ? step : { type: "thinking", step });
		run = [];
	};
	for (const step of steps) {
		if (step.type === "call" && isCardCall({ ...step.call, awaitingApproval: pending.has(step.call.toolCallId) })) {
			flush();
			parts.push(step);
		} else run.push(step);
	}
	flush();
	return parts;
}

/** The group's icon speaks for its weightiest kind of step. */
const ICON_RANK: ToolCategory[] = ["edit", "command", "other", "search", "list", "read"];

function leadingCall(steps: readonly ToolLike[]): ToolLike | undefined {
	for (const category of ICON_RANK) {
		const found = steps.find((step) => categoryOf(step.display) === category);
		if (found) return found;
	}
	return steps[0];
}

/** "Edited a file, read files, ran commands": one clause per kind, in first-seen order. */
function usePhrase(): (counts: readonly CategoryCount[]) => string {
	const { t } = useTranslation();
	return (counts) => {
		const clauses = counts.map(({ category, title, count }) =>
			category === "other" ? t("tools.phrase.other", { title: title ?? "" }) : t(`tools.phrase.${category}`, { count }),
		);
		const text = clauses.join(t("tools.phrase.separator"));
		return text.charAt(0).toUpperCase() + text.slice(1);
	};
}

function targetOf(display: ToolDisplay): string {
	switch (display.kind) {
		case "file_read":
			return display.path ? basename(display.path) : "";
		case "search":
			return display.mode === "list" ? display.path || "." : display.pattern || display.path || "";
		case "shell":
			return (display.command.split(/\r\n?|\n/, 1)[0] ?? "").trim();
		case "file_change":
			return display.files.map((file) => basename(file.path)).join(", ");
		default:
			return display.summary ?? "";
	}
}

function ToolGroup({ steps: run, tools, pending }: { steps: ToolStep[]; tools: Tools; pending: ReadonlySet<string> }) {
	const { t } = useTranslation();
	const phrase = usePhrase();
	const verb = useToolVerb();
	const [open, setOpen] = useState(false);
	// The steps as the user thinks of them: a script's own calls in its place.
	const steps = flattenCalls(callsOf(run), tools).map((step) => ({
		...step,
		display: resolvedDisplay(step, tools),
		state: callState(tools[step.toolCallId], pending.has(step.toolCallId)),
	}));
	const active = steps.findLast((step) => step.state === "running" || step.state === "pending");
	const tail = run.at(-1);
	const thinking = !active && tail?.type === "thinking" && tail.streaming;
	const failed = steps.filter((step) => step.state === "error" || step.state === "blocked").length;
	const lead = leadingCall(steps);
	return (
		<div className="my-0.5">
			<button
				type="button"
				onClick={() => setOpen(!open)}
				aria-expanded={open}
				className="argon-process -mx-1.5 group/tool flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-0.5 text-left text-[0.9em] text-muted-foreground transition-colors hover:bg-muted/45 hover:text-foreground"
			>
				{active || thinking ? (
					<CallIcon state="running" />
				) : (
					<CallIcon state="done" display={lead?.display} name={lead?.name} />
				)}
				<span className="shrink-0">{phrase(summarize(steps))}</span>
				{thinking ? (
					<span className="argon-shimmer shrink-0">· {t("chat.thinkingInProgress")}</span>
				) : active ? (
					<span className="min-w-0 truncate font-mono fs-code text-muted-foreground/75">
						· {verb(active.display, active.name, true)} {targetOf(active.display)}
					</span>
				) : (
					failed > 0 && <span className="shrink-0 text-destructive">· {t("tools.failedCount", { count: failed })}</span>
				)}
				<ChevronRight
					className={cn(
						"size-3.5 shrink-0 transition-transform",
						open ? "rotate-90" : "opacity-0 group-hover/tool:opacity-100",
					)}
				/>
			</button>
			<Collapse open={open} className="mt-1 ml-1.5 border-l border-border/75 pl-3">
				{run.map((step) =>
					step.type === "call" ? (
						<Call key={step.call.toolCallId} call={step.call} tools={tools} pending={pending} nested />
					) : (
						<ThinkingBlock key={step.key} text={step.text} streaming={step.streaming} />
					),
				)}
			</Collapse>
		</div>
	);
}

function Call({
	call,
	tools,
	pending,
	nested,
}: {
	call: ToolCallBlock;
	tools: Tools;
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

export function ToolRun({
	steps,
	tools,
	pendingApprovals,
}: {
	steps: ToolStep[];
	tools: Tools;
	pendingApprovals: ReadonlySet<string>;
}) {
	return (
		<div>
			{partition(steps, pendingApprovals, tools).map((part) => {
				if (part.type === "call")
					return <Call key={part.call.toolCallId} call={part.call} tools={tools} pending={pendingApprovals} />;
				if (part.type === "thinking")
					return <ThinkingBlock key={part.step.key} text={part.step.text} streaming={part.step.streaming} />;
				const first = part.steps[0];
				const key = first?.type === "call" ? first.call.toolCallId : first?.key;
				return <ToolGroup key={key} steps={part.steps} tools={tools} pending={pendingApprovals} />;
			})}
		</div>
	);
}
