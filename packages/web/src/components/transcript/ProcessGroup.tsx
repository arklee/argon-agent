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

/** What a live group says it is doing: plain strings, so a rebuilt but equal one is no change. */
type LiveTitle =
	| { type: "call"; label: string; target: string; mono: boolean; full?: string }
	| { type: "thinking"; label: string; detail?: string };

const sameLiveTitle = (a: LiveTitle | undefined, b: LiveTitle | undefined) =>
	a === b || (a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b));

function GroupTitle({ group }: { group: Group }) {
	const { t } = useTranslation();
	const phrase = usePhrase();
	const verb = useToolVerb();
	const { counts, active, failed } = group.summary;
	const live: LiveTitle | undefined = !group.live
		? undefined
		: active?.type === "call"
			? (() => {
					const target = rowTarget(active.call.display, active.call.display.summary ?? "", t);
					return {
						type: "call" as const,
						label: verb(active.call.display, active.call.name, true),
						target: target.text,
						mono: target.mono,
						...(target.full ? { full: target.full } : {}),
					};
				})()
			: {
					type: "thinking",
					label: counts.length ? t("chat.nextStep", { done: phrase(counts) }) : t("chat.thinkingInProgress"),
					...(active?.title ? { detail: active.title } : {}),
				};
	// Calls and thoughts can come several times a second; the title changes at a readable pace. Once the
	// group has ended its summary shows at once.
	const shown = useSteady(live, { same: sameLiveTitle, immediate: !group.live });
	if (shown?.type === "call")
		return (
			<>
				<CallIcon state="running" />
				<span className="argon-shimmer shrink-0">{shown.label}</span>
				{shown.target && (
					<span
						title={shown.full}
						className={cn("min-w-0 truncate text-foreground/85", shown.mono && "font-mono fs-code")}
					>
						{shown.target}
					</span>
				)}
			</>
		);
	if (shown)
		return (
			<>
				<Brain className="size-3.5 shrink-0 animate-pulse" />
				<span className="argon-shimmer min-w-0 truncate">{shown.label}</span>
				{shown.detail && <span className="min-w-0 truncate text-muted-foreground/75">· {shown.detail}</span>}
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

/** Show the step without a header: there is only one. */
function flat(group: Group): boolean {
	return group.steps.length === 1;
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
				<GroupTitle group={group} />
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
