import type { SessionState, SessionTreeNode } from "@argon/shared";
import { Bookmark, Crosshair, GitFork, Link2, Maximize2 } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { TreeNodeHoverCard, useTreeHoverPreview } from "@/components/TreeNodeHoverCard";
import { Button } from "@/components/ui/button";
import type { t as i18nT } from "@/i18n";
import {
	ancestorIdsOf,
	type CompactOverflowGroup,
	layoutCompactTree,
	TREE_RAIL_BADGE_RESERVE,
	TREE_RAIL_LANE_GAP,
	TREE_RAIL_PADDING,
	TREE_RAIL_STEP_GAP,
} from "@/lib/tree-layout";
import { cn } from "@/lib/utils";
import { useSidePanel } from "@/stores/side-panel";
import { useTreeView } from "@/stores/tree-view";

const OVERFLOW_CLOSE_DELAY_MS = 160;
const POPOVER_MARGIN = 8;
const POPOVER_GAP = 8;

function buildRailEdgePath(
	x1: number,
	y1: number,
	x2: number,
	y2: number,
	orientation: "vertical" | "horizontal",
): string {
	if (orientation === "vertical") {
		if (x1 === x2) return `M ${x1} ${y1} L ${x2} ${y2}`;
		const yBend = Math.min(y2, y1 + TREE_RAIL_STEP_GAP);
		const midY = (y1 + yBend) / 2;
		const curve = `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${yBend}`;
		return y2 > yBend ? `${curve} L ${x2} ${y2}` : curve;
	}
	if (y1 === y2) return `M ${x1} ${y1} L ${x2} ${y2}`;
	const xBend = Math.min(x2, x1 + TREE_RAIL_STEP_GAP);
	const midX = (x1 + xBend) / 2;
	const curve = `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${xBend} ${y2}`;
	return x2 > xBend ? `${curve} L ${x2} ${y2}` : curve;
}

function nodeLabelText(node: SessionTreeNode, translate: typeof i18nT): string {
	if (node.kind === "compaction") return translate("tree.milestone.compaction");
	if (node.kind === "branch_summary") return translate("tree.milestone.branchSummary");
	return node.userPreview ?? node.assistantPreview ?? translate("tree.emptyTurn");
}

interface OverflowPopoverState {
	group: CompactOverflowGroup;
	anchorRect: DOMRect;
	pinned: boolean;
}

export function SessionTreeRail({
	session,
	orientation,
	disabledHover = false,
}: {
	session: SessionState;
	orientation: "vertical" | "horizontal";
	disabledHover?: boolean;
}) {
	const { t } = useTranslation();
	const setTreeExpanded = useSidePanel((s) => s.setTreeExpanded);

	const snapshot = useTreeView((s) => s.snapshots[session.sessionId]);
	const loading = useTreeView((s) => s.loading);
	const selectedNodeId = useTreeView((s) => s.selectedNodeId);
	const highlightedNodeId = useTreeView((s) =>
		s.scrollHighlight?.sessionId === session.sessionId ? s.scrollHighlight.nodeId : undefined,
	);
	const syncWithChat = useTreeView((s) => s.syncWithChat);
	const focusRequest = useTreeView((s) => s.focusRequest);
	const ensureSession = useTreeView((s) => s.ensureSession);
	const loadTree = useTreeView((s) => s.loadTree);
	const selectNode = useTreeView((s) => s.selectNode);
	const setScrollHighlight = useTreeView((s) => s.setScrollHighlight);
	const toggleSyncWithChat = useTreeView((s) => s.toggleSyncWithChat);
	const requestScrollChat = useTreeView((s) => s.requestScrollChat);

	const [hoveredNodeId, setHoveredNodeId] = useState<string>();
	const [viewportSize, setViewportSize] = useState({ width: 0, height: 0 });
	const [overflowPopover, setOverflowPopover] = useState<OverflowPopoverState | null>(null);

	const viewportRef = useRef<HTMLDivElement>(null);
	const nodeRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
	const centeredSessionRef = useRef<string | undefined>(undefined);
	const prevActiveLeafRef = useRef<{ sessionId: string; activeLeafId: string | null } | undefined>(undefined);
	const overflowCloseTimerRef = useRef<number | undefined>(undefined);

	const { preview, scheduleOpen, scheduleClose, cancelClose, cancelAndClose } = useTreeHoverPreview(disabledHover);

	const clearOverflowCloseTimer = useCallback(() => {
		if (overflowCloseTimerRef.current !== undefined) {
			window.clearTimeout(overflowCloseTimerRef.current);
			overflowCloseTimerRef.current = undefined;
		}
	}, []);

	const closeOverflowPopover = useCallback(() => {
		clearOverflowCloseTimer();
		setOverflowPopover(null);
	}, [clearOverflowCloseTimer]);

	const scheduleOverflowClose = useCallback(() => {
		clearOverflowCloseTimer();
		overflowCloseTimerRef.current = window.setTimeout(() => {
			overflowCloseTimerRef.current = undefined;
			setOverflowPopover((prev) => (prev?.pinned ? prev : null));
		}, OVERFLOW_CLOSE_DELAY_MS);
	}, [clearOverflowCloseTimer]);

	useEffect(() => clearOverflowCloseTimer, [clearOverflowCloseTimer]);

	useEffect(() => {
		if (disabledHover) closeOverflowPopover();
	}, [disabledHover, closeOverflowPopover]);

	// Reload when session switches or transcript updates (same triggers as SessionTreeCanvas).
	// biome-ignore lint/correctness/useExhaustiveDependencies: Reload when status or item count changes.
	useEffect(() => {
		ensureSession(session.sessionId);
		void loadTree(session.sessionId);
	}, [ensureSession, loadTree, session.sessionId, session.status, session.items.length]);

	const isVertical = orientation === "vertical";

	const fullLayout = useMemo(() => (snapshot ? layoutCompactTree(snapshot) : undefined), [snapshot]);

	const availableCross = isVertical ? viewportSize.width : viewportSize.height;
	const layout = useMemo(() => {
		if (!snapshot || !fullLayout) return undefined;
		if (availableCross <= 0) return fullLayout;
		const maxLanesNoBadge = Math.max(1, Math.floor((availableCross - TREE_RAIL_PADDING * 2) / TREE_RAIL_LANE_GAP) + 1);
		if (fullLayout.laneCount <= maxLanesNoBadge) return fullLayout;
		const maxLanesWithBadge = Math.max(
			1,
			Math.floor((availableCross - TREE_RAIL_PADDING - TREE_RAIL_BADGE_RESERVE) / TREE_RAIL_LANE_GAP) + 1,
		);
		return layoutCompactTree(snapshot, { maxLanes: maxLanesWithBadge, selectedNodeId });
	}, [snapshot, fullLayout, availableCross, selectedNodeId]);

	const hoveredAncestors = useMemo(
		() => (snapshot && hoveredNodeId ? ancestorIdsOf(snapshot, hoveredNodeId) : new Set<string>()),
		[snapshot, hoveredNodeId],
	);

	const selectedAncestors = useMemo(
		() => (snapshot && selectedNodeId ? ancestorIdsOf(snapshot, selectedNodeId) : new Set<string>()),
		[snapshot, selectedNodeId],
	);

	const updateViewportMetrics = useCallback(() => {
		const el = viewportRef.current;
		if (!el) return;
		setViewportSize({ width: el.clientWidth, height: el.clientHeight });
	}, []);

	useEffect(() => {
		const el = viewportRef.current;
		if (!el) return;
		updateViewportMetrics();
		const observer = new ResizeObserver(updateViewportMetrics);
		observer.observe(el);
		return () => observer.disconnect();
	}, [updateViewportMetrics]);

	const shouldCenterSingleLane = (layout?.laneCount ?? 1) === 1 && (layout?.overflowGroups.length ?? 0) === 0;

	const coordsFor = useCallback(
		(index: number, lane: number) => {
			if (isVertical) {
				const x =
					shouldCenterSingleLane && viewportSize.width > 0
						? Math.max(TREE_RAIL_PADDING, viewportSize.width / 2)
						: TREE_RAIL_PADDING + lane * TREE_RAIL_LANE_GAP;
				const y = TREE_RAIL_PADDING + index * TREE_RAIL_STEP_GAP;
				return { x, y };
			}
			const x = TREE_RAIL_PADDING + index * TREE_RAIL_STEP_GAP;
			const y =
				shouldCenterSingleLane && viewportSize.height > 0
					? Math.max(TREE_RAIL_PADDING, viewportSize.height / 2)
					: TREE_RAIL_PADDING + lane * TREE_RAIL_LANE_GAP;
			return { x, y };
		},
		[isVertical, shouldCenterSingleLane, viewportSize.height, viewportSize.width],
	);

	const canvasWidth = useMemo(() => {
		if (!layout) return 0;
		if (isVertical) return Math.max(1, viewportSize.width);
		return TREE_RAIL_PADDING * 2 + Math.max(0, layout.rowCount - 1) * TREE_RAIL_STEP_GAP;
	}, [isVertical, layout, viewportSize.width]);

	const canvasHeight = useMemo(() => {
		if (!layout) return 0;
		if (isVertical) return TREE_RAIL_PADDING * 2 + Math.max(0, layout.rowCount - 1) * TREE_RAIL_STEP_GAP;
		return Math.max(1, viewportSize.height);
	}, [isVertical, layout, viewportSize.height]);

	const scrollNodeIntoView = useCallback((nodeId: string, behavior: ScrollBehavior = "smooth") => {
		const btn = nodeRefs.current.get(nodeId);
		if (!btn) return;
		btn.scrollIntoView({ block: "nearest", inline: "nearest", behavior });
	}, []);

	const focusActiveLeaf = useCallback(() => {
		const active = snapshot?.nodes.find((n) => n.isActiveLeaf);
		if (active) {
			scrollNodeIntoView(active.id, "smooth");
		}
	}, [snapshot, scrollNodeIntoView]);

	// Scroll active leaf into view once when opening a session in rail mode.
	useEffect(() => {
		if (!snapshot || !layout || centeredSessionRef.current === `${snapshot.sessionId}:${orientation}`) return;
		const active = snapshot.nodes.find((n) => n.isActiveLeaf);
		if (!active) return;
		centeredSessionRef.current = `${snapshot.sessionId}:${orientation}`;
		requestAnimationFrame(() => scrollNodeIntoView(active.id, "auto"));
	}, [snapshot, layout, orientation, scrollNodeIntoView]);

	// Honor explicit focus requests (e.g. from chat locate button or chat scroll sync).
	useEffect(() => {
		if (!focusRequest || focusRequest.sessionId !== session.sessionId) return;
		scrollNodeIntoView(focusRequest.nodeId, "smooth");
	}, [focusRequest, session.sessionId, scrollNodeIntoView]);

	// Auto-follow the latest active leaf when syncWithChat is enabled (highlight only, never select).
	useEffect(() => {
		if (!snapshot) return;
		const prev = prevActiveLeafRef.current;
		prevActiveLeafRef.current = { sessionId: snapshot.sessionId, activeLeafId: snapshot.activeLeafId };
		if (
			syncWithChat &&
			prev &&
			prev.sessionId === snapshot.sessionId &&
			prev.activeLeafId !== snapshot.activeLeafId &&
			snapshot.activeLeafId
		) {
			setScrollHighlight(snapshot.sessionId, snapshot.activeLeafId);
			scrollNodeIntoView(snapshot.activeLeafId, "smooth");
		}
	}, [snapshot, syncWithChat, setScrollHighlight, scrollNodeIntoView]);

	// Sort edges so muted draw first, hovered ancestors next, and active path on top.
	const orderedEdges = useMemo(() => {
		if (!layout) return [];
		return [...layout.edges].sort((a, b) => {
			const rank = (edge: (typeof layout.edges)[number]) =>
				edge.isActive ? 2 : hoveredAncestors.has(edge.fromId) && hoveredAncestors.has(edge.toId) ? 1 : 0;
			return rank(a) - rank(b);
		});
	}, [layout, hoveredAncestors]);

	const selectedItem = selectedNodeId ? layout?.nodeMap.get(selectedNodeId) : undefined;
	const selectedPos = selectedItem ? coordsFor(selectedItem.index, selectedItem.lane) : undefined;

	const handleSelect = useCallback(
		(node: SessionTreeNode, stepId?: string) => {
			cancelAndClose();
			closeOverflowPopover();
			selectNode(node.id, stepId);
			if (useTreeView.getState().syncWithChat) {
				// Only follow in chat when the node is on the visible branch; switching branches is an explicit action.
				if (node.isOnActivePath) requestScrollChat(session.sessionId, node.entryIds);
			}
		},
		[cancelAndClose, closeOverflowPopover, selectNode, requestScrollChat, session.sessionId],
	);

	const moveSelectionBy = (delta: -1 | 1, currentIndex: number) => {
		if (!layout) return;
		const nextItem = layout.nodes[currentIndex + delta];
		if (!nextItem) return;
		cancelAndClose();
		closeOverflowPopover();
		selectNode(nextItem.node.id, undefined);
		const btn = nodeRefs.current.get(nextItem.node.id);
		if (btn) {
			btn.focus({ preventScroll: true });
			btn.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
		}
	};

	if (loading && !snapshot) {
		return (
			<div className="flex flex-1 items-center justify-center bg-muted/15 text-xs text-muted-foreground">
				{t("common.loading")}
			</div>
		);
	}

	if (!snapshot || !layout || layout.nodes.length === 0) {
		return (
			<div className="flex flex-1 items-center justify-center bg-muted/15 p-2">
				<GitFork className="size-4 text-muted-foreground/60" />
			</div>
		);
	}

	return (
		<div
			className={cn(
				"relative flex min-h-0 min-w-0 flex-1 select-none overflow-hidden bg-muted/15",
				isVertical ? "flex-col" : "flex-row",
			)}
		>
			{/* Start edge control: expand to main view */}
			<div
				className={cn(
					"flex shrink-0 items-center justify-center bg-background/60",
					isVertical ? "h-9 border-b px-1" : "w-9 border-r py-1",
				)}
			>
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					title={t("tree.expandToMain")}
					aria-label={t("tree.expandToMain")}
					onClick={() => setTreeExpanded(session.sessionId)}
				>
					<Maximize2 className="size-3.5" />
				</Button>
			</div>

			{/* Scrollable rail viewport (scrolls only along the time axis; cross axis never clips) */}
			<div className="relative min-h-0 min-w-0 flex-1">
				<div
					ref={viewportRef}
					onScroll={() => {
						cancelAndClose();
						closeOverflowPopover();
						updateViewportMetrics();
					}}
					className={cn(
						"h-full w-full",
						isVertical ? "overflow-y-auto overflow-x-hidden" : "overflow-x-auto overflow-y-hidden",
					)}
				>
					<div style={{ width: Math.max(1, canvasWidth), height: Math.max(1, canvasHeight) }} className="relative">
						{/* Selected row/column highlight strip */}
						{selectedPos && (
							<div
								aria-hidden="true"
								style={
									isVertical
										? { top: selectedPos.y - 12, height: 24, left: 0, right: 0 }
										: { left: selectedPos.x - 12, width: 24, top: 0, bottom: 0 }
								}
								className="pointer-events-none absolute bg-primary/10"
							/>
						)}

						<svg
							aria-hidden="true"
							className="pointer-events-none absolute inset-0 overflow-visible"
							width={Math.max(1, canvasWidth)}
							height={Math.max(1, canvasHeight)}
						>
							{orderedEdges.map((edge) => {
								const p1 = coordsFor(edge.fromIndex, edge.fromLane);
								const p2 = coordsFor(edge.toIndex, edge.toLane);
								const hovered = hoveredAncestors.has(edge.fromId) && hoveredAncestors.has(edge.toId);
								return (
									<path
										key={edge.id}
										d={buildRailEdgePath(p1.x, p1.y, p2.x, p2.y, orientation)}
										fill="none"
										strokeLinecap="round"
										className={cn(
											"transition-colors duration-150",
											edge.isActive
												? "stroke-primary stroke-[2]"
												: hovered
													? "stroke-foreground/65 stroke-[1.75]"
													: "stroke-border stroke-[1.5]",
										)}
									/>
								);
							})}
						</svg>

						{layout.nodes.map((item) => {
							const { node, index, lane } = item;
							const { x, y } = coordsFor(index, lane);
							const selected = selectedNodeId === node.id;
							const hoveredPath = hoveredAncestors.has(node.id);
							const highlighted = !selected && highlightedNodeId === node.id;
							const isMilestone = node.kind === "compaction" || node.kind === "branch_summary";
							const title = nodeLabelText(node, t);

							return (
								<button
									key={node.id}
									ref={(el) => {
										if (el) nodeRefs.current.set(node.id, el);
										else nodeRefs.current.delete(node.id);
									}}
									type="button"
									role="treeitem"
									aria-selected={selected}
									aria-label={title}
									style={{ left: x - 12, top: y - 12, width: 24, height: 24 }}
									onMouseEnter={(e) => {
										setHoveredNodeId(node.id);
										setOverflowPopover((prev) => (prev?.pinned ? prev : null));
										scheduleOpen(node, e.currentTarget);
									}}
									onMouseLeave={() => {
										setHoveredNodeId((prev) => (prev === node.id ? undefined : prev));
										scheduleClose();
									}}
									onClick={() => handleSelect(node)}
									onKeyDown={(e) => {
										const prevKey = isVertical ? "ArrowUp" : "ArrowLeft";
										const nextKey = isVertical ? "ArrowDown" : "ArrowRight";
										if (e.key === prevKey) {
											e.preventDefault();
											moveSelectionBy(-1, index);
										} else if (e.key === nextKey) {
											e.preventDefault();
											moveSelectionBy(1, index);
										}
									}}
									className="group absolute flex cursor-pointer items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
								>
									<span className="relative flex items-center justify-center">
										<span
											className={cn(
												"block transition-transform duration-100 group-hover:scale-125",
												isMilestone ? "size-2 rotate-45 rounded-[2px]" : "size-2 rounded-full",
												node.isOnActivePath
													? "bg-primary"
													: hoveredPath
														? "border-[1.5px] border-foreground/70 bg-background"
														: "border-[1.5px] border-muted-foreground/60 bg-background",
												node.isActiveLeaf && "ring-2 ring-primary/35 ring-offset-1 ring-offset-background",
												selected && "scale-125 ring-2 ring-primary/45 ring-offset-1 ring-offset-background",
												highlighted && "scale-125 ring-2 ring-primary/25 ring-offset-1 ring-offset-background",
												!selected && node.isError && "ring-2 ring-destructive/60",
												!selected && !node.isError && node.aborted && "ring-2 ring-amber-500/60",
											)}
										/>
										{node.label && (
											<span className="absolute -top-1 -right-1 size-1 rounded-full bg-amber-500 ring-1 ring-background" />
										)}
									</span>
								</button>
							);
						})}

						{/* +N overflow branch pills */}
						{layout.overflowGroups.map((group) => {
							const parentPos = coordsFor(group.parentIndex, group.parentLane);
							const containsSelected = group.branches.some((b) => selectedAncestors.has(b.headNode.id));
							const isOpen = overflowPopover?.group.parentId === group.parentId;
							return (
								<button
									key={`overflow-${group.parentId}`}
									type="button"
									data-overflow-pill
									aria-expanded={isOpen}
									aria-label={t("tree.moreBranches", { count: group.branches.length })}
									title={t("tree.moreBranches", { count: group.branches.length })}
									style={isVertical ? { right: 4, top: parentPos.y - 9 } : { bottom: 4, left: parentPos.x - 11 }}
									onMouseEnter={(e) => {
										if (disabledHover) return;
										cancelAndClose();
										clearOverflowCloseTimer();
										const rect = e.currentTarget.getBoundingClientRect();
										setOverflowPopover((prev) =>
											prev?.pinned && prev.group.parentId !== group.parentId
												? prev
												: { group, anchorRect: rect, pinned: prev?.pinned ?? false },
										);
									}}
									onMouseLeave={scheduleOverflowClose}
									onClick={(e) => {
										e.stopPropagation();
										cancelAndClose();
										clearOverflowCloseTimer();
										const rect = e.currentTarget.getBoundingClientRect();
										setOverflowPopover((prev) =>
											prev?.pinned && prev.group.parentId === group.parentId
												? null
												: { group, anchorRect: rect, pinned: true },
										);
									}}
									className={cn(
										"absolute flex h-[18px] min-w-[22px] cursor-pointer items-center justify-center rounded-full border px-1 font-mono text-[10px] font-medium leading-none shadow-2xs transition-colors",
										containsSelected || isOpen
											? "border-primary/50 bg-primary/15 text-primary"
											: "border-border bg-background text-muted-foreground hover:border-foreground/40 hover:text-foreground",
									)}
								>
									+{group.branches.length}
								</button>
							);
						})}
					</div>
				</div>
			</div>

			{/* End edge control: sync toggle & focus active leaf */}
			<div
				className={cn(
					"flex shrink-0 items-center justify-center gap-0.5 bg-background/60",
					isVertical ? "h-9 flex-row border-t px-1" : "w-9 flex-col border-l py-1",
				)}
			>
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					title={syncWithChat ? t("tree.syncWithChatOn") : t("tree.syncWithChat")}
					aria-label={syncWithChat ? t("tree.syncWithChatOn") : t("tree.syncWithChat")}
					aria-pressed={syncWithChat}
					onClick={toggleSyncWithChat}
					className={cn(syncWithChat && "bg-primary/15 text-primary hover:bg-primary/20 hover:text-primary")}
				>
					<Link2 className="size-3.5" />
				</Button>
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					title={t("tree.focusActive")}
					aria-label={t("tree.focusActive")}
					onClick={focusActiveLeaf}
				>
					<Crosshair className="size-3.5" />
				</Button>
			</div>

			<TreeNodeHoverCard
				preview={preview}
				preferredSide={isVertical ? "right" : "bottom"}
				onMouseEnter={cancelClose}
				onMouseLeave={scheduleClose}
				onSelectStep={handleSelect}
			/>

			<RailOverflowPopover
				popover={overflowPopover}
				preferredSide={isVertical ? "right" : "bottom"}
				selectedAncestors={selectedAncestors}
				onMouseEnter={clearOverflowCloseTimer}
				onMouseLeave={scheduleOverflowClose}
				onClose={closeOverflowPopover}
				onSelectBranch={(node) => handleSelect(node)}
			/>
		</div>
	);
}

function RailOverflowPopover({
	popover,
	preferredSide,
	selectedAncestors,
	onMouseEnter,
	onMouseLeave,
	onClose,
	onSelectBranch,
}: {
	popover: OverflowPopoverState | null;
	preferredSide: "right" | "bottom";
	selectedAncestors: ReadonlySet<string>;
	onMouseEnter: () => void;
	onMouseLeave: () => void;
	onClose: () => void;
	onSelectBranch: (node: SessionTreeNode) => void;
}) {
	const { t } = useTranslation();
	const cardRef = useRef<HTMLDivElement>(null);
	const [position, setPosition] = useState<{ left: number; top: number; ready: boolean }>({
		left: -9999,
		top: -9999,
		ready: false,
	});

	useLayoutEffect(() => {
		const el = cardRef.current;
		if (!popover || !el) return;
		const { anchorRect } = popover;
		const cardWidth = el.offsetWidth;
		const cardHeight = el.offsetHeight;
		const vw = window.innerWidth;
		const vh = window.innerHeight;

		let left: number;
		let top: number;

		if (preferredSide === "bottom") {
			top = anchorRect.bottom + POPOVER_GAP;
			if (top + cardHeight > vh - POPOVER_MARGIN) {
				const flipped = anchorRect.top - cardHeight - POPOVER_GAP;
				if (flipped >= POPOVER_MARGIN) top = flipped;
			}
			top = Math.max(POPOVER_MARGIN, Math.min(vh - cardHeight - POPOVER_MARGIN, top));
			left = Math.max(POPOVER_MARGIN, Math.min(vw - cardWidth - POPOVER_MARGIN, anchorRect.left - 8));
		} else {
			left = anchorRect.right + POPOVER_GAP;
			if (left + cardWidth > vw - POPOVER_MARGIN) {
				const flipped = anchorRect.left - cardWidth - POPOVER_GAP;
				if (flipped >= POPOVER_MARGIN) left = flipped;
			}
			left = Math.max(POPOVER_MARGIN, Math.min(vw - cardWidth - POPOVER_MARGIN, left));
			top = Math.max(POPOVER_MARGIN, Math.min(vh - cardHeight - POPOVER_MARGIN, anchorRect.top - 4));
		}

		setPosition({ left, top, ready: true });
	}, [popover, preferredSide]);

	useEffect(() => {
		if (!popover) return;
		const onPointerDown = (e: PointerEvent) => {
			const target = e.target as HTMLElement | null;
			if (!target) return;
			if (cardRef.current?.contains(target) || target.closest("[data-overflow-pill]")) return;
			onClose();
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		window.addEventListener("pointerdown", onPointerDown);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("pointerdown", onPointerDown);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [popover, onClose]);

	if (!popover) return null;

	const { group } = popover;

	return createPortal(
		// biome-ignore lint/a11y/noStaticElementInteractions: Hover bridge keeps the overflow popover open while moving into it.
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
			className="fixed z-50 w-64 overflow-hidden rounded-xl border bg-popover p-1.5 text-xs text-popover-foreground shadow-lg"
		>
			<div className="px-2 py-1 text-[11px] font-medium text-muted-foreground">
				{t("tree.moreBranches", { count: group.branches.length })}
			</div>
			<div className="max-h-60 space-y-0.5 overflow-y-auto">
				{group.branches.map((branch) => {
					const isSelectedBranch = selectedAncestors.has(branch.headNode.id);
					const title = nodeLabelText(branch.headNode, t);
					return (
						<button
							key={branch.headNode.id}
							type="button"
							onClick={() => onSelectBranch(branch.headNode)}
							className={cn(
								"flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors",
								isSelectedBranch ? "bg-primary/12 text-foreground" : "hover:bg-muted text-foreground",
							)}
						>
							<span
								className={cn(
									"size-2 shrink-0 rounded-full",
									isSelectedBranch
										? "bg-primary"
										: branch.hasError
											? "border-[1.5px] border-destructive bg-background"
											: "border-[1.5px] border-muted-foreground/60 bg-background",
								)}
							/>
							<span className="min-w-0 flex-1 truncate">{title}</span>
							{branch.label && (
								<span className="inline-flex max-w-16 shrink-0 items-center gap-0.5 truncate rounded bg-amber-500/15 px-1 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
									<Bookmark className="size-2.5 shrink-0" />
									<span className="truncate">{branch.label}</span>
								</span>
							)}
							{branch.hasError && (
								<span className="shrink-0 rounded bg-destructive/15 px-1 py-0.5 text-[10px] font-medium text-destructive">
									{t("tree.errorBadge")}
								</span>
							)}
							{branch.nodeCount > 1 && (
								<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-muted-foreground">
									{t("tree.hiddenNodesCount", { count: branch.nodeCount })}
								</span>
							)}
						</button>
					);
				})}
			</div>
		</div>,
		document.body,
	);
}
