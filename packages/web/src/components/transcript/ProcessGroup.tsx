/**
 * One process group (decisions D45): thoughts and calls between two replies. A header line names what the
 * group did ("Read files, ran commands") or, while it is live, what it is doing now; it opens into one row
 * per step. It starts closed whatever its state (docs/transcript-redesign.md), so a group is always one
 * line until the user opens it. A group of a single step shows that step's own line instead: a header over
 * it would only repeat it, and the two are the same height, so the second step arriving moves nothing.
 */

import { Brain, ChevronRight, Code2 } from "lucide-react";
import { memo, type ReactNode, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Collapse } from "@/components/Collapse";
import { ThinkingBlock } from "@/components/ThinkingBlock";
import { rowTarget, ToolCallCard } from "@/components/ToolCallCard";
import { CallIcon, usePhrase, useToolVerb } from "@/components/ToolSummary";
import { PROCESS_DETAIL, PROCESS_ROW, PROCESS_ROW_HOVER } from "@/components/transcript/row";
import { useSteady } from "@/lib/steady";
import { categoryOf } from "@/lib/transcript/build";
import { useItemOpen } from "@/lib/transcript/disclosure";
import type { CallRef, Group, Step, ToolCategory, Tools } from "@/lib/transcript/types";
import { cn } from "@/lib/utils";
import { rendererFor } from "@/tools";

/** The group's icon speaks for its weightiest kind of call. */
const ICON_RANK: ToolCategory[] = ["edit", "command", "other", "search", "list", "read"];

function leadingCall(steps: readonly Step[]): CallRef | undefined {
	const calls = steps.flatMap((step) => (step.type === "call" ? [step.call] : []));
	for (const category of ICON_RANK) {
		const found = calls.find((call) => categoryOf(call.display) === category);
		if (found) return found;
	}
	return undefined;
}

/**
 * A group's title. While live it says what the group has done so far, in the same words its finished title
 * will use ("Read files, searched code…"), or that the model is thinking before any call: the words change
 * only when a new kind of step appears, never for each call (docs/transcript-redesign.md). The current
 * call is in the open group, not the title. A call waiting for approval is the exception: said at once.
 */
function GroupTitle({ group, pending }: { group: Group; pending: ReadonlySet<string> }) {
	const { t } = useTranslation();
	const phrase = usePhrase();
	const verb = useToolVerb();
	const { counts, failed } = group.summary;
	const waiting = group.steps.find((step) => step.type === "call" && pending.has(step.call.toolCallId));
	const label = counts.length
		? group.live
			? `${phrase(counts)}…`
			: phrase(counts)
		: !group.live
			? t("chat.thought")
			: group.steps.some((step) => step.type !== "thought")
				? t("chat.working")
				: t("chat.thinkingInProgress");
	const shown = useSteady(label, { immediate: !group.live });
	if (waiting?.type === "call") {
		const target = rowTarget(waiting.call.display, waiting.call.display.summary ?? "", t);
		return (
			<>
				<CallIcon state="approval" />
				<span className="shrink-0 text-amber-600 dark:text-amber-400">{t("tools.waitingApproval")}</span>
				<span
					title={target.full}
					className={cn("min-w-0 truncate text-foreground/85", target.mono && "font-mono fs-code")}
				>
					{verb(waiting.call.display, waiting.call.name, true)} {target.text}
				</span>
			</>
		);
	}
	if (group.live)
		return (
			<>
				{counts.length ? <CallIcon state="running" /> : <Brain className="size-3.5 shrink-0 animate-pulse" />}
				<span className="argon-shimmer min-w-0 truncate">{shown}</span>
				{failed > 0 && <span className="shrink-0 text-destructive">· {t("tools.failedCount", { count: failed })}</span>}
			</>
		);
	if (!counts.length)
		return (
			<>
				<Brain className="size-3.5 shrink-0" />
				<span className="min-w-0 truncate">{t("chat.thought")}</span>
			</>
		);
	const lead = leadingCall(group.steps);
	return (
		<>
			<CallIcon state="done" display={lead?.display} name={lead?.name} />
			<span className="min-w-0 truncate">{phrase(counts)}</span>
			{failed > 0 && <span className="shrink-0 text-destructive">· {t("tools.failedCount", { count: failed })}</span>}
		</>
	);
}

/** "The N steps above ran via codemode": opens the script and its output. */
function ScriptLine({ call, count, tools }: { call: CallRef; count: number; tools: Tools }) {
	const { t } = useTranslation();
	const [open, setOpen] = useItemOpen(`script:${call.toolCallId}`);
	const tool = tools[call.toolCallId];
	const status = tool?.status;
	const view = {
		toolCallId: call.toolCallId,
		name: call.name,
		source: call.source,
		display: call.display,
		args: tool?.args ?? call.args,
		tool,
		children: [],
		renderChildren: () => null,
	};
	const { Body } = rendererFor(view);
	return (
		<div>
			<button
				type="button"
				onClick={() => setOpen(!open)}
				aria-expanded={open}
				className={cn("group/via", PROCESS_ROW, PROCESS_ROW_HOVER)}
			>
				<Code2 className="size-3.5 shrink-0" />
				<span className="truncate">{t("tools.viaAbove", { count, name: call.name })}</span>
				{status === "error" && <span className="text-destructive">· {t("tools.commandFailed")}</span>}
				<ChevronRight
					className={cn(
						"size-3 shrink-0 transition-transform",
						open ? "rotate-90" : "opacity-0 group-hover/via:opacity-100",
					)}
				/>
			</button>
			<Collapse open={open}>
				<div className={PROCESS_DETAIL}>
					<Body view={view} />
				</div>
			</Collapse>
		</div>
	);
}

function StepRow({ step, tools, pending }: { step: Step; tools: Tools; pending: ReadonlySet<string> }) {
	switch (step.type) {
		case "thought":
			return <ThinkingBlock id={step.key} text={step.text} streaming={step.streaming} />;
		case "call":
			return (
				<ToolCallCard
					call={step.call}
					tool={tools[step.call.toolCallId]}
					awaitingApproval={pending.has(step.call.toolCallId)}
				/>
			);
		case "script":
			return <ScriptLine call={step.call} count={step.count} tools={tools} />;
	}
}

function Steps({ steps, tools, pending }: { steps: readonly Step[]; tools: Tools; pending: ReadonlySet<string> }) {
	return (
		<div className="space-y-1">
			{steps.map((step) => (
				<StepRow key={step.key} step={step} tools={tools} pending={pending} />
			))}
		</div>
	);
}

/** Within this many pixels of the end counts as at the end. */
const STICK_PX = 24;

/**
 * An opened group scrolls inside itself once taller than about the space between a user message and the
 * composer, so a long one does not stretch the transcript. While the group is live it follows new steps,
 * unless the user has scrolled up inside it.
 */
function StepsScroller({ live, steps, children }: { live: boolean; steps: readonly Step[]; children: ReactNode }) {
	const ref = useRef<HTMLDivElement>(null);
	const atEnd = useRef(true);
	// biome-ignore lint/correctness/useExhaustiveDependencies: follow whenever the steps change.
	useLayoutEffect(() => {
		const box = ref.current;
		if (box && live && atEnd.current) box.scrollTop = box.scrollHeight;
	}, [live, steps]);
	return (
		<div
			ref={ref}
			onScroll={(event) => {
				const box = event.currentTarget;
				atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight < STICK_PX;
			}}
			onWheel={(event) => {
				// A wheel turn this box absorbs is not the user leaving the bottom of the transcript.
				const box = event.currentTarget;
				const canScroll =
					event.deltaY < 0 ? box.scrollTop > 0 : box.scrollTop + box.clientHeight < box.scrollHeight - 1;
				if (canScroll) event.stopPropagation();
			}}
			className="max-h-[max(16rem,calc(var(--chat-viewport-h,100dvh)-9rem))] overflow-y-auto pr-1 pl-3"
		>
			{children}
		</div>
	);
}

/**
 * Show the step without a header: there is only one and the group has ended. A live group keeps its header
 * even for one step, so its line does not switch between a step's wording and a group's as calls arrive.
 */
function flat(group: Group): boolean {
	return group.steps.length === 1 && !group.live;
}

interface ProcessGroupProps {
	group: Group;
	open: boolean;
	onToggle: () => void;
	/** The group's calls (and what their scripts made); other tools are left out so the row re-renders less. */
	tools: Tools;
	pending: ReadonlySet<string>;
}

function ProcessGroupView({ group, open, onToggle, tools, pending }: ProcessGroupProps) {
	if (flat(group)) return <Steps steps={group.steps} tools={tools} pending={pending} />;
	return (
		<div>
			<button
				type="button"
				onClick={onToggle}
				aria-expanded={open}
				className={cn("group/head", PROCESS_ROW, PROCESS_ROW_HOVER)}
			>
				<GroupTitle group={group} pending={pending} />
				<ChevronRight
					className={cn(
						"size-3.5 shrink-0 transition-transform",
						open ? "rotate-90" : "opacity-0 group-hover/head:opacity-100",
					)}
				/>
			</button>
			<Collapse open={open} className="mt-1 ml-1.5 border-l border-border/75">
				<StepsScroller live={group.live} steps={group.steps}>
					<Steps steps={group.steps} tools={tools} pending={pending} />
				</StepsScroller>
			</Collapse>
		</div>
	);
}

function sameCall(a: CallRef, b: CallRef): boolean {
	return (
		a.toolCallId === b.toolCallId &&
		a.name === b.name &&
		a.args === b.args &&
		a.argsText === b.argsText &&
		a.source === b.source &&
		(a.display === b.display || JSON.stringify(a.display) === JSON.stringify(b.display))
	);
}

function sameStep(a: Step, b: Step | undefined): boolean {
	if (!b || a.type !== b.type || a.key !== b.key) return false;
	if (a.type === "thought" && b.type === "thought") return a.text === b.text && a.streaming === b.streaming;
	if (a.type === "script" && b.type === "script") return a.count === b.count && sameCall(a.call, b.call);
	return a.type === "call" && b.type === "call" && sameCall(a.call, b.call);
}

/** Same tool states for the same ids. */
export function sameTools(a: Tools, b: Tools): boolean {
	const keys = Object.keys(b);
	return keys.length === Object.keys(a).length && keys.every((key) => a[key] === b[key]);
}

/**
 * The transcript rebuilds its groups on every streamed delta; a group re-renders only when its own steps,
 * state or tools changed.
 */
export const ProcessGroup = memo(
	ProcessGroupView,
	(prev, next) =>
		prev.open === next.open &&
		prev.pending === next.pending &&
		prev.group.live === next.group.live &&
		prev.group.steps.length === next.group.steps.length &&
		prev.group.steps.every((step, i) => sameStep(step, next.group.steps[i])) &&
		JSON.stringify(prev.group.summary) === JSON.stringify(next.group.summary) &&
		sameTools(prev.tools, next.tools),
);
