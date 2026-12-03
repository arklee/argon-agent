import type { SessionTreeNode } from "@argon/shared";
import { Bookmark, ChevronDown, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { StepKindIcon } from "@/components/SessionTreeDetails";
import { formatTokens } from "@/lib/format";
import { nodeContextTokens } from "@/lib/tree-stats";
import { cn } from "@/lib/utils";

const HOVER_OPEN_DELAY_MS = 280;
const HOVER_CLOSE_DELAY_MS = 140;
const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 8;

export interface TreeHoverPreviewState {
	node: SessionTreeNode;
	anchorRect: DOMRect;
}

export function useTreeHoverPreview(disabled = false) {
	const [preview, setPreview] = useState<TreeHoverPreviewState | null>(null);
	const openTimerRef = useRef<number | undefined>(undefined);
	const closeTimerRef = useRef<number | undefined>(undefined);

	const clearTimers = useCallback(() => {
		if (openTimerRef.current !== undefined) {
			window.clearTimeout(openTimerRef.current);
			openTimerRef.current = undefined;
		}
		if (closeTimerRef.current !== undefined) {
			window.clearTimeout(closeTimerRef.current);
			closeTimerRef.current = undefined;
		}
	}, []);

	const cancelAndClose = useCallback(() => {
		clearTimers();
		setPreview(null);
	}, [clearTimers]);

	const cancelClose = useCallback(() => {
		if (closeTimerRef.current !== undefined) {
			window.clearTimeout(closeTimerRef.current);
			closeTimerRef.current = undefined;
		}
	}, []);

	const scheduleOpen = useCallback(
		(node: SessionTreeNode, anchorEl: HTMLElement) => {
			if (disabled) return;
			clearTimers();
			openTimerRef.current = window.setTimeout(() => {
				openTimerRef.current = undefined;
				if (!anchorEl.isConnected) return;
				setPreview({ node, anchorRect: anchorEl.getBoundingClientRect() });
			}, HOVER_OPEN_DELAY_MS);
		},
		[disabled, clearTimers],
	);

	const scheduleClose = useCallback(() => {
		if (openTimerRef.current !== undefined) {
			window.clearTimeout(openTimerRef.current);
			openTimerRef.current = undefined;
		}
		if (closeTimerRef.current !== undefined) {
			window.clearTimeout(closeTimerRef.current);
		}
		closeTimerRef.current = window.setTimeout(() => {
			closeTimerRef.current = undefined;
			setPreview(null);
		}, HOVER_CLOSE_DELAY_MS);
	}, []);

	useEffect(() => {
		if (disabled) cancelAndClose();
	}, [disabled, cancelAndClose]);

	useEffect(() => clearTimers, [clearTimers]);

	return {
		preview,
		scheduleOpen,
		scheduleClose,
		cancelClose,
		cancelAndClose,
	};
}

export function TreeNodeHoverCard({
	preview,
	preferredSide = "right",
	onMouseEnter,
	onMouseLeave,
	onSelectStep,
}: {
	preview: TreeHoverPreviewState | null;
	preferredSide?: "right" | "bottom";
	onMouseEnter: () => void;
	onMouseLeave: () => void;
	onSelectStep: (node: SessionTreeNode, stepId: string) => void;
}) {
	const { t } = useTranslation();
	const cardRef = useRef<HTMLDivElement>(null);
	const [stepsExpanded, setStepsExpanded] = useState(false);
	const [position, setPosition] = useState<{ left: number; top: number; ready: boolean }>({
		left: -9999,
		top: -9999,
		ready: false,
	});

	// Collapse steps list when switching to a different hovered node.
	const nodeId = preview?.node.id;
	// biome-ignore lint/correctness/useExhaustiveDependencies: Reset expansion state when hovered node changes.
	useEffect(() => {
		setStepsExpanded(false);
	}, [nodeId]);

	// Recompute fixed coordinates after render or steps expansion so the popover stays in the viewport.
	// biome-ignore lint/correctness/useExhaustiveDependencies: Re-measure when steps toggle changes height.
	useLayoutEffect(() => {
		const el = cardRef.current;
		if (!preview || !el) return;
		const { anchorRect } = preview;
		const cardWidth = el.offsetWidth;
		const cardHeight = el.offsetHeight;
		const vw = window.innerWidth;
		const vh = window.innerHeight;

		let left: number;
		let top: number;

		if (preferredSide === "bottom") {
			top = anchorRect.bottom + ANCHOR_GAP;
			if (top + cardHeight > vh - VIEWPORT_MARGIN) {
				const flipped = anchorRect.top - cardHeight - ANCHOR_GAP;
				if (flipped >= VIEWPORT_MARGIN) top = flipped;
			}
			top = Math.max(VIEWPORT_MARGIN, Math.min(vh - cardHeight - VIEWPORT_MARGIN, top));
			left = Math.max(VIEWPORT_MARGIN, Math.min(vw - cardWidth - VIEWPORT_MARGIN, anchorRect.left - 8));
		} else {
			left = anchorRect.right + ANCHOR_GAP;
			if (left + cardWidth > vw - VIEWPORT_MARGIN) {
				const flipped = anchorRect.left - cardWidth - ANCHOR_GAP;
				if (flipped >= VIEWPORT_MARGIN) left = flipped;
			}
			left = Math.max(VIEWPORT_MARGIN, Math.min(vw - cardWidth - VIEWPORT_MARGIN, left));
			top = Math.max(VIEWPORT_MARGIN, Math.min(vh - cardHeight - VIEWPORT_MARGIN, anchorRect.top - 4));
		}

		setPosition({ left, top, ready: true });
	}, [preview, preferredSide, stepsExpanded]);

	if (!preview) return null;

	const { node } = preview;
	const title =
		node.kind === "compaction"
			? t("tree.milestone.compaction")
			: node.kind === "branch_summary"
				? t("tree.milestone.branchSummary")
				: (node.userPreview ?? node.assistantPreview ?? t("tree.emptyTurn"));
	const contextTokens = nodeContextTokens(node);
	const totalTokens = node.totalUsage?.totalTokens;

	return createPortal(
		// biome-ignore lint/a11y/noStaticElementInteractions: Hover bridge keeps the preview open while moving into it.
		<div
			ref={cardRef}
			data-tree-controls
			onMouseEnter={onMouseEnter}
			onMouseLeave={onMouseLeave}
			style={{
				left: position.left,
				top: position.top,
				visibility: position.ready ? "visible" : "hidden",
			}}
			className="fixed z-50 flex max-h-80 w-72 flex-col overflow-hidden rounded-xl border bg-popover text-xs text-popover-foreground shadow-lg"
		>
			<div className="space-y-2 p-3">
				<div className="space-y-1">
					<p className="line-clamp-2 font-medium leading-snug text-foreground">{title}</p>
					{(node.isActiveLeaf || node.label || node.isError || node.aborted) && (
						<div className="flex flex-wrap items-center gap-1">
							{node.isActiveLeaf && (
								<span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
									{t("tree.currentBadge")}
								</span>
							)}
							{node.label && (
								<span className="inline-flex max-w-36 items-center gap-0.5 truncate rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
									<Bookmark className="size-2.5 shrink-0" />
									<span className="truncate">{node.label}</span>
								</span>
							)}
							{node.isError && (
								<span className="rounded bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
									{t("tree.errorBadge")}
								</span>
							)}
							{node.aborted && (
								<span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
									{t("tree.abortedBadge")}
								</span>
							)}
						</div>
					)}
				</div>

				{(contextTokens !== undefined || (totalTokens !== undefined && totalTokens > 0) || node.model) && (
					<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[11px] text-muted-foreground">
						{totalTokens !== undefined && totalTokens > 0 && (
							<span className="tabular-nums">
								{t("tree.usage.totalTokens")}:{" "}
								<span className="font-medium text-foreground">{formatTokens(totalTokens)}</span>
							</span>
						)}
						{contextTokens !== undefined && (
							<span className="tabular-nums">
								{t("tree.usage.context")}:{" "}
								<span className="font-medium text-foreground">{formatTokens(contextTokens)}</span>
							</span>
						)}
						{node.model && (
							<span className="max-w-full truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">
								{node.model}
							</span>
						)}
					</div>
				)}
			</div>

			{node.steps.length > 0 && (
				<div className="border-t bg-muted/20">
					<button
						type="button"
						onClick={(e) => {
							e.stopPropagation();
							setStepsExpanded((v) => !v);
						}}
						className="flex w-full items-center justify-between px-3 py-1.5 text-left text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground"
					>
						<span>{t("tree.inspector.steps", { count: node.steps.length })}</span>
						{stepsExpanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
					</button>

					{stepsExpanded && (
						<div className="max-h-40 space-y-0.5 overflow-y-auto border-t px-1.5 py-1">
							{node.steps.map((step) => (
								<button
									key={step.entryId}
									type="button"
									onClick={(e) => {
										e.stopPropagation();
										onSelectStep(node, step.entryId);
									}}
									className={cn(
										"flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[11px]",
										"text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
									)}
								>
									<StepKindIcon kind={step.kind} />
									<span className="min-w-0 flex-1 truncate">{step.preview}</span>
									{step.hasTrace && (
										<span
											title={t("tree.request.hasTrace")}
											className="size-1.5 shrink-0 rounded-full bg-emerald-500"
										/>
									)}
									{step.usage?.totalTokens ? (
										<span className="shrink-0 font-mono text-[10px] tabular-nums">
											{formatTokens(step.usage.totalTokens)}
										</span>
									) : null}
								</button>
							))}
						</div>
					)}
				</div>
			)}
		</div>,
		document.body,
	);
}
