import type {
	EntryTrace,
	SessionState,
	SessionTreeNode,
	SessionTreeSnapshot,
	SessionTreeStep,
	UsageInfo,
} from "@argon/shared";
import {
	ArrowLeft,
	Bookmark,
	ChevronDown,
	ChevronRight,
	CopyPlus,
	Crosshair,
	GitBranch,
	GitCommitHorizontal,
	GitFork,
	Maximize2,
	MessageSquare,
	Minimize2,
	PanelBottom,
	PanelRight,
	Pencil,
	Play,
	RotateCcw,
	Scan,
	Sparkles,
	Tag,
	Wrench,
	X,
	ZoomIn,
	ZoomOut,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { CopyButton } from "@/components/MessageActions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { t as i18nT } from "@/i18n";
import { formatCurrency, formatNumber, formatTokens } from "@/lib/format";
import {
	ancestorIdsOf,
	type LayoutNode,
	layoutSessionTree,
	TREE_STEP_ROW_HEIGHT,
	TREE_TURN_COMPACT_HEIGHT,
} from "@/lib/tree-layout";
import { cacheHitPercent, computePathStats, nodeContextTokens } from "@/lib/tree-stats";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";
import { useSidePanel } from "@/stores/side-panel";
import {
	TREE_AUTO_HORIZONTAL_BREAKPOINT,
	TREE_CANVAS_MIN_HEIGHT,
	TREE_CANVAS_MIN_WIDTH,
	TREE_INSPECTOR_DEFAULT_HEIGHT,
	TREE_INSPECTOR_DEFAULT_WIDTH,
	TREE_INSPECTOR_MIN_HEIGHT,
	TREE_INSPECTOR_MIN_WIDTH,
	useTreeView,
} from "@/stores/tree-view";

const MIN_SCALE = 0.35;
const MAX_SCALE = 1.5;

function clampScale(scale: number): number {
	return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
}

function stepKindLabel(kind: SessionTreeStep["kind"], translate: typeof i18nT): string {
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

export function SessionTreeTab(_props: { cwd: string }) {
	const { t } = useTranslation();
	const activeSessionId = useApp((s) => s.activeSessionId);
	const session = useApp((s) => (s.activeSessionId ? s.sessionStates[s.activeSessionId] : undefined));
	const treeExpandedSessionId = useSidePanel((s) => s.treeExpandedSessionId);

	if (!activeSessionId || !session) {
		return (
			<div className="flex flex-1 items-center justify-center p-4 text-center text-sm text-muted-foreground">
				{t("tree.empty")}
			</div>
		);
	}

	if (treeExpandedSessionId === session.sessionId) {
		return <SessionTreeInspector session={session} inSidePanelForExpanded />;
	}

	return <SessionTreeView session={session} />;
}

export function SessionTreeMainView({ session }: { session: SessionState }) {
	return <SessionTreeCanvas session={session} expanded />;
}

export function SessionTreeView({ session }: { session: SessionState }) {
	const { t } = useTranslation();
	const containerRef = useRef<HTMLDivElement>(null);
	const [containerSize, setContainerSize] = useState({ width: 0, height: 0 });
	const [resizing, setResizing] = useState(false);

	const inspectorDock = useTreeView((s) => s.inspectorDock);
	const inspectorWidth = useTreeView((s) => s.inspectorWidth);
	const inspectorHeight = useTreeView((s) => s.inspectorHeight);
	const setInspectorWidth = useTreeView((s) => s.setInspectorWidth);
	const setInspectorHeight = useTreeView((s) => s.setInspectorHeight);
	const selectedNodeId = useTreeView((s) => s.selectedNodeId);
	const snapshot = useTreeView((s) => s.snapshots[session.sessionId]);

	const hasSelectedNode = Boolean(selectedNodeId && snapshot?.nodes.some((n) => n.id === selectedNodeId));

	useEffect(() => {
		const el = containerRef.current;
		if (!el) return;
		const measure = () => {
			setContainerSize({ width: el.clientWidth, height: el.clientHeight });
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(el);
		return () => observer.disconnect();
	}, []);

	const resolvedDock: "bottom" | "right" =
		inspectorDock === "bottom"
			? "bottom"
			: inspectorDock === "right"
				? "right"
				: containerSize.width >= TREE_AUTO_HORIZONTAL_BREAKPOINT
					? "right"
					: "bottom";

	const maxBottomHeight =
		containerSize.height > 0 ? Math.max(TREE_INSPECTOR_MIN_HEIGHT, containerSize.height - TREE_CANVAS_MIN_HEIGHT) : 480;
	const clampedHeight = Math.min(
		maxBottomHeight,
		Math.max(TREE_INSPECTOR_MIN_HEIGHT, inspectorHeight ?? TREE_INSPECTOR_DEFAULT_HEIGHT),
	);

	const maxRightWidth = containerSize.width > 0 ? Math.max(180, containerSize.width - TREE_CANVAS_MIN_WIDTH) : 440;
	const minRightWidth = Math.min(TREE_INSPECTOR_MIN_WIDTH, maxRightWidth);
	const clampedWidth = Math.min(maxRightWidth, Math.max(minRightWidth, inspectorWidth ?? TREE_INSPECTOR_DEFAULT_WIDTH));

	return (
		<div
			ref={containerRef}
			className={cn(
				"flex min-h-0 flex-1 overflow-hidden",
				resolvedDock === "right" ? "flex-row" : "flex-col",
				resizing && "select-none",
			)}
		>
			<SessionTreeCanvas session={session} expanded={false} />

			{hasSelectedNode && (
				<>
					<TreeResizeHandle
						orientation={resolvedDock === "right" ? "vertical" : "horizontal"}
						label={t("tree.resizeInspector")}
						size={resolvedDock === "right" ? clampedWidth : clampedHeight}
						min={resolvedDock === "right" ? minRightWidth : TREE_INSPECTOR_MIN_HEIGHT}
						onResizingChange={setResizing}
						onReset={() => {
							if (resolvedDock === "right") setInspectorWidth(undefined);
							else setInspectorHeight(undefined);
						}}
						onResize={(next) => {
							if (resolvedDock === "right") {
								setInspectorWidth(Math.round(Math.min(maxRightWidth, Math.max(minRightWidth, next))));
							} else {
								setInspectorHeight(Math.round(Math.min(maxBottomHeight, Math.max(TREE_INSPECTOR_MIN_HEIGHT, next))));
							}
						}}
					/>
					<div
						style={resolvedDock === "right" ? { width: clampedWidth } : { height: clampedHeight }}
						className={cn(
							"flex min-h-0 min-w-0 shrink-0 flex-col bg-background",
							resolvedDock === "right" ? "border-l" : "border-t",
						)}
					>
						<SessionTreeInspector session={session} showDockControls resolvedDock={resolvedDock} />
					</div>
				</>
			)}
		</div>
	);
}

function TreeResizeHandle({
	orientation,
	label,
	size,
	min,
	onResize,
	onReset,
	onResizingChange,
}: {
	orientation: "vertical" | "horizontal";
	label: string;
	size: number;
	min: number;
	onResize(size: number): void;
	onReset(): void;
	onResizingChange?(resizing: boolean): void;
}) {
	const [resizing, setResizing] = useState(false);
	const isVertical = orientation === "vertical";
	const setBoth = (next: boolean) => {
		setResizing(next);
		onResizingChange?.(next);
	};

	return (
		<div className={cn("relative z-20 shrink-0", isVertical ? "w-0" : "h-0")}>
			{/* biome-ignore lint/a11y/useSemanticElements: a focusable separator is the ARIA window splitter pattern. */}
			<div
				role="separator"
				aria-orientation={orientation}
				aria-label={label}
				aria-valuemin={min}
				aria-valuenow={Math.round(size)}
				tabIndex={0}
				className={cn(
					"absolute outline-none",
					isVertical
						? "inset-y-0 -left-1 w-2 cursor-col-resize after:absolute after:inset-y-0 after:left-[3px] after:w-0.5"
						: "inset-x-0 -top-1 h-2 cursor-row-resize after:absolute after:inset-x-0 after:top-[3px] after:h-0.5",
					"after:transition-colors hover:after:bg-ring/50 focus-visible:after:bg-ring",
					resizing && "after:bg-ring/50",
				)}
				onDoubleClick={onReset}
				onKeyDown={(event) => {
					const delta = isVertical
						? event.key === "ArrowLeft"
							? 16
							: event.key === "ArrowRight"
								? -16
								: 0
						: event.key === "ArrowUp"
							? 16
							: event.key === "ArrowDown"
								? -16
								: 0;
					if (!delta) return;
					event.preventDefault();
					onResize(size + delta);
				}}
				onPointerDown={(event) => {
					if (event.button !== 0) return;
					event.preventDefault();
					const handle = event.currentTarget;
					handle.setPointerCapture(event.pointerId);
					const startPos = isVertical ? event.clientX : event.clientY;
					const startSize = size;
					setBoth(true);
					const body = document.body.style;
					const restore = { cursor: body.cursor, userSelect: body.userSelect };
					body.cursor = isVertical ? "col-resize" : "row-resize";
					body.userSelect = "none";
					const onMove = (move: PointerEvent) => {
						const pos = isVertical ? move.clientX : move.clientY;
						onResize(startSize + (startPos - pos));
					};
					const onEnd = (end: PointerEvent) => {
						const endPos = isVertical ? end.clientX : end.clientY;
						if (end.type === "pointerup" && endPos !== startPos) onMove(end);
						handle.removeEventListener("pointermove", onMove);
						handle.removeEventListener("pointerup", onEnd);
						handle.removeEventListener("pointercancel", onEnd);
						body.cursor = restore.cursor;
						body.userSelect = restore.userSelect;
						setBoth(false);
					};
					handle.addEventListener("pointermove", onMove);
					handle.addEventListener("pointerup", onEnd);
					handle.addEventListener("pointercancel", onEnd);
				}}
			/>
		</div>
	);
}

function SessionTreeCanvas({ session, expanded }: { session: SessionState; expanded: boolean }) {
	const { t } = useTranslation();
	const setTreeExpanded = useSidePanel((s) => s.setTreeExpanded);

	const snapshot = useTreeView((s) => s.snapshots[session.sessionId]);
	const loading = useTreeView((s) => s.loading);
	const selectedNodeId = useTreeView((s) => s.selectedNodeId);
	const selectedStepId = useTreeView((s) => s.selectedStepId);
	const expandedNodeIds = useTreeView((s) => s.expandedNodeIds);
	const ensureSession = useTreeView((s) => s.ensureSession);
	const loadTree = useTreeView((s) => s.loadTree);
	const selectNode = useTreeView((s) => s.selectNode);
	const toggleNodeExpanded = useTreeView((s) => s.toggleNodeExpanded);

	const [hoveredNodeId, setHoveredNodeId] = useState<string>();
	const [transform, setTransform] = useState({ x: 40, y: 40, scale: 1 });

	const viewportRef = useRef<HTMLDivElement>(null);
	const [viewportEl, setViewportEl] = useState<HTMLDivElement | null>(null);
	const setViewportRef = useCallback((el: HTMLDivElement | null) => {
		viewportRef.current = el;
		setViewportEl(el);
	}, []);
	const dragRef = useRef<{
		pointerId: number;
		startX: number;
		startY: number;
		originX: number;
		originY: number;
		moved: boolean;
	} | null>(null);
	const initializedSessionRef = useRef<string | undefined>(undefined);

	// Reload when session switches or transcript updates (e.g. turn finishes or branch switches).
	// biome-ignore lint/correctness/useExhaustiveDependencies: Reload when status or item count changes.
	useEffect(() => {
		ensureSession(session.sessionId);
		void loadTree(session.sessionId);
	}, [ensureSession, loadTree, session.sessionId, session.status, session.items.length]);

	const expandedIdSet = useMemo(() => new Set(Object.keys(expandedNodeIds)), [expandedNodeIds]);

	const layout = useMemo(
		() => (snapshot ? layoutSessionTree(snapshot, expandedIdSet) : undefined),
		[snapshot, expandedIdSet],
	);

	const hoveredAncestors = useMemo(
		() => (snapshot && hoveredNodeId ? ancestorIdsOf(snapshot, hoveredNodeId) : new Set<string>()),
		[snapshot, hoveredNodeId],
	);

	const fitView = useCallback(() => {
		const vp = viewportRef.current;
		if (!vp || !layout || layout.width === 0 || layout.height === 0) return;
		const rect = vp.getBoundingClientRect();
		const pad = 48;
		const availW = Math.max(120, rect.width - pad * 2);
		const availH = Math.max(120, rect.height - pad * 2);
		const scale = clampScale(Math.min(1, availW / layout.width, availH / layout.height));
		const x = (rect.width - layout.width * scale) / 2;
		const y = Math.max(pad, (rect.height - layout.height * scale) / 2);
		setTransform({ x, y, scale });
	}, [layout]);

	const focusNode = useCallback(
		(nodeId: string) => {
			const vp = viewportRef.current;
			const item = layout?.nodeMap.get(nodeId);
			if (!vp || !item) return;
			const rect = vp.getBoundingClientRect();
			const scale = transform.scale;
			const cx = item.x + item.width / 2;
			const cy = item.y + item.height / 2;
			setTransform({
				x: rect.width / 2 - cx * scale,
				y: rect.height / 2 - cy * scale,
				scale,
			});
		},
		[layout, transform.scale],
	);

	const focusActiveLeaf = useCallback(() => {
		const active = snapshot?.nodes.find((n) => n.isActiveLeaf);
		if (active) focusNode(active.id);
		else fitView();
	}, [snapshot, focusNode, fitView]);

	// Center the view when opening a session's tree for the first time.
	useEffect(() => {
		if (!snapshot || !layout || initializedSessionRef.current === snapshot.sessionId) return;
		initializedSessionRef.current = snapshot.sessionId;
		const vp = viewportRef.current;
		if (vp && layout.width > 0 && layout.height > 0) {
			const rect = vp.getBoundingClientRect();
			if (layout.width <= rect.width - 80 && layout.height <= rect.height - 80) {
				fitView();
			} else {
				const active = snapshot.nodes.find((n) => n.isActiveLeaf);
				if (active) {
					const item = layout.nodeMap.get(active.id);
					if (item) {
						setTransform({
							x: rect.width / 2 - (item.x + item.width / 2),
							y: rect.height / 2 - (item.y + item.height / 2),
							scale: 1,
						});
						return;
					}
				}
				fitView();
			}
		}
	}, [snapshot, layout, fitView]);

	// Native wheel listener: scroll wheel zooms around the pointer; drag pans the canvas.
	useEffect(() => {
		if (!viewportEl) return;
		const onWheel = (e: WheelEvent) => {
			e.preventDefault();
			const deltaY = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
			if (deltaY === 0) return;
			const rect = viewportEl.getBoundingClientRect();
			const pointerX = e.clientX - rect.left;
			const pointerY = e.clientY - rect.top;
			const sensitivity = e.ctrlKey || e.metaKey ? 0.008 : 0.002;
			const factor = Math.exp(-deltaY * sensitivity);
			setTransform((prev) => {
				const nextScale = clampScale(prev.scale * factor);
				const ratio = nextScale / prev.scale;
				return {
					scale: nextScale,
					x: pointerX - (pointerX - prev.x) * ratio,
					y: pointerY - (pointerY - prev.y) * ratio,
				};
			});
		};
		viewportEl.addEventListener("wheel", onWheel, { passive: false });
		return () => viewportEl.removeEventListener("wheel", onWheel);
	}, [viewportEl]);

	// Escape clears selection first, or exits expanded main view.
	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.isComposing) return;
			const target = e.target as HTMLElement | null;
			if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
				return;
			}
			if (selectedNodeId) {
				selectNode(undefined, undefined);
				return;
			}
			if (expanded) setTreeExpanded(undefined);
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [selectedNodeId, selectNode, expanded, setTreeExpanded]);

	const handleSelectNode = (node: SessionTreeNode, stepId?: string) => {
		selectNode(node.id, stepId);
		if (expanded) {
			useSidePanel.getState().show("tree");
		}
	};

	const zoomBy = (factor: number) => {
		const vp = viewportRef.current;
		if (!vp) return;
		const rect = vp.getBoundingClientRect();
		const cx = rect.width / 2;
		const cy = rect.height / 2;
		setTransform((prev) => {
			const nextScale = clampScale(prev.scale * factor);
			const ratio = nextScale / prev.scale;
			return {
				scale: nextScale,
				x: cx - (cx - prev.x) * ratio,
				y: cy - (cy - prev.y) * ratio,
			};
		});
	};

	// Sort edges so muted ones draw first, hovered next, and active path on top.
	const orderedEdges = useMemo(() => {
		if (!layout) return [];
		return [...layout.edges].sort((a, b) => {
			const rank = (edge: (typeof layout.edges)[number]) =>
				edge.isActive ? 2 : hoveredAncestors.has(edge.fromId) && hoveredAncestors.has(edge.toId) ? 1 : 0;
			return rank(a) - rank(b);
		});
	}, [layout, hoveredAncestors]);

	if (loading && !snapshot) {
		return (
			<div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">{t("common.loading")}</div>
		);
	}

	if (!snapshot || !layout || snapshot.nodes.length === 0) {
		return (
			<div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
				<GitFork className="size-8 text-muted-foreground/60" />
				<p className="text-sm text-muted-foreground">{t("tree.empty")}</p>
				{expanded && (
					<Button variant="outline" size="sm" onClick={() => setTreeExpanded(undefined)}>
						<Minimize2 className="size-3.5" />
						{t("tree.restoreToPanel")}
					</Button>
				)}
			</div>
		);
	}

	return (
		<div
			ref={setViewportRef}
			className="@container/canvas relative min-h-0 min-w-0 flex-1 select-none overflow-hidden bg-[radial-gradient(color-mix(in_oklch,var(--border),transparent_40%)_1px,transparent_1px)] [background-size:20px_20px]"
			onPointerDown={(e) => {
				if (e.button !== 0) return;
				const target = e.target as HTMLElement;
				if (target.closest("[data-tree-node]") || target.closest("[data-tree-controls]")) return;
				e.currentTarget.setPointerCapture(e.pointerId);
				dragRef.current = {
					pointerId: e.pointerId,
					startX: e.clientX,
					startY: e.clientY,
					originX: transform.x,
					originY: transform.y,
					moved: false,
				};
			}}
			onPointerMove={(e) => {
				const drag = dragRef.current;
				if (!drag || drag.pointerId !== e.pointerId) return;
				const dx = e.clientX - drag.startX;
				const dy = e.clientY - drag.startY;
				if (Math.abs(dx) > 3 || Math.abs(dy) > 3) drag.moved = true;
				if (drag.moved) {
					setTransform((prev) => ({ ...prev, x: drag.originX + dx, y: drag.originY + dy }));
				}
			}}
			onPointerUp={(e) => {
				const drag = dragRef.current;
				if (!drag || drag.pointerId !== e.pointerId) return;
				dragRef.current = null;
				if (!drag.moved) {
					selectNode(undefined, undefined);
				}
			}}
			onPointerCancel={() => {
				dragRef.current = null;
			}}
		>
			{/* Top-left status bar */}
			<div
				data-tree-controls
				className="absolute top-3 left-3 z-10 flex items-center gap-2 rounded-lg border bg-background/90 px-2.5 py-1.5 text-xs shadow-sm backdrop-blur"
			>
				<GitFork className="size-3.5 text-primary" />
				<span className="font-medium">{t("tree.title")}</span>
				<span className="text-muted-foreground">{t("tree.branchCount", { count: snapshot.branchCount })}</span>
			</div>

			{/* Bottom-left zoom & navigation controls */}
			<div
				data-tree-controls
				className="absolute bottom-3 left-3 z-10 flex items-center gap-1 rounded-lg border bg-background/90 p-1 shadow-sm backdrop-blur"
			>
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					title={t("tree.zoomOut")}
					aria-label={t("tree.zoomOut")}
					onClick={() => zoomBy(1 / 1.2)}
				>
					<ZoomOut />
				</Button>
				<span className="w-10 text-center font-mono text-[11px] tabular-nums text-muted-foreground">
					{Math.round(transform.scale * 100)}%
				</span>
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					title={t("tree.zoomIn")}
					aria-label={t("tree.zoomIn")}
					onClick={() => zoomBy(1.2)}
				>
					<ZoomIn />
				</Button>
				<div className="mx-0.5 h-4 w-px bg-border" />
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					title={t("tree.fitView")}
					aria-label={t("tree.fitView")}
					onClick={fitView}
				>
					<Scan />
				</Button>
				<Button
					type="button"
					variant="ghost"
					size="icon-xs"
					title={t("tree.focusActive")}
					aria-label={t("tree.focusActive")}
					onClick={focusActiveLeaf}
				>
					<Crosshair />
				</Button>
				<div className="mx-0.5 h-4 w-px bg-border" />
				<Button
					type="button"
					variant="ghost"
					size="xs"
					title={expanded ? t("tree.restoreToPanel") : t("tree.expandToMain")}
					onClick={() => setTreeExpanded(expanded ? undefined : session.sessionId)}
				>
					{expanded ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
					<span className="hidden @md/canvas:inline">
						{expanded ? t("tree.restoreToPanel") : t("tree.expandToMain")}
					</span>
				</Button>
			</div>

			{/* Transformed canvas layer */}
			<div
				style={{
					transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`,
					transformOrigin: "0 0",
					width: Math.max(1, layout.width),
					height: Math.max(1, layout.height),
				}}
				className="relative transition-transform duration-75 ease-out"
			>
				<svg
					aria-hidden="true"
					className="pointer-events-none absolute inset-0 overflow-visible"
					width={Math.max(1, layout.width)}
					height={Math.max(1, layout.height)}
				>
					{orderedEdges.map((edge) => {
						const hovered = hoveredAncestors.has(edge.fromId) && hoveredAncestors.has(edge.toId);
						return (
							<path
								key={edge.id}
								d={edge.path}
								fill="none"
								strokeLinecap="round"
								className={cn(
									"transition-colors duration-150",
									edge.isActive
										? "stroke-primary stroke-[2.25]"
										: hovered
											? "stroke-foreground/60 stroke-[2]"
											: "stroke-border stroke-[1.5]",
								)}
							/>
						);
					})}
				</svg>

				{layout.nodes.map((item) => (
					<TreeNodeCard
						key={item.node.id}
						item={item}
						selected={selectedNodeId === item.node.id}
						selectedStepId={selectedNodeId === item.node.id ? selectedStepId : undefined}
						hoveredPath={hoveredAncestors.has(item.node.id)}
						onHover={(hover) => setHoveredNodeId(hover ? item.node.id : undefined)}
						onSelect={(stepId) => handleSelectNode(item.node, stepId)}
						onToggleExpand={() => toggleNodeExpanded(item.node.id)}
					/>
				))}
			</div>
		</div>
	);
}

function SessionTreeInspector({
	session,
	showDockControls = false,
	resolvedDock,
	inSidePanelForExpanded = false,
}: {
	session: SessionState;
	showDockControls?: boolean;
	resolvedDock?: "bottom" | "right";
	inSidePanelForExpanded?: boolean;
}) {
	const { t } = useTranslation();
	const setTreeExpanded = useSidePanel((s) => s.setTreeExpanded);
	const navigateSessionTree = useApp((s) => s.navigateSessionTree);
	const setTreeEntryLabel = useApp((s) => s.setTreeEntryLabel);
	const cloneBranch = useApp((s) => s.cloneBranch);

	const snapshot = useTreeView((s) => s.snapshots[session.sessionId]);
	const selectedNodeId = useTreeView((s) => s.selectedNodeId);
	const selectedStepId = useTreeView((s) => s.selectedStepId);
	const inspectorTab = useTreeView((s) => s.inspectorTab);
	const inspectorDock = useTreeView((s) => s.inspectorDock);
	const loadTree = useTreeView((s) => s.loadTree);
	const selectNode = useTreeView((s) => s.selectNode);
	const setInspectorTab = useTreeView((s) => s.setInspectorTab);
	const setInspectorDock = useTreeView((s) => s.setInspectorDock);

	const [busy, setBusy] = useState(false);
	const [editingLabel, setEditingLabel] = useState(false);
	const [labelDraft, setLabelDraft] = useState("");
	const inspectorScrollRef = useRef<HTMLDivElement>(null);
	const overviewScrollTopRef = useRef<Map<string, number>>(new Map());
	const prevSelectionRef = useRef<{ nodeId?: string; stepId?: string }>({});

	const selectedNode = useMemo(() => snapshot?.nodes.find((n) => n.id === selectedNodeId), [snapshot, selectedNodeId]);
	const selectedStep = useMemo(
		() => selectedNode?.steps.find((s) => s.entryId === selectedStepId),
		[selectedNode, selectedStepId],
	);

	// Preserve overview scroll position when drilling into a step and returning to the turn.
	useLayoutEffect(() => {
		const scroller = inspectorScrollRef.current;
		const prev = prevSelectionRef.current;
		prevSelectionRef.current = { nodeId: selectedNodeId, stepId: selectedStepId };
		if (!scroller || inspectorTab !== "overview") return;
		if (selectedNodeId && !selectedStepId && prev.nodeId === selectedNodeId && prev.stepId) {
			const saved = overviewScrollTopRef.current.get(selectedNodeId);
			if (saved !== undefined) scroller.scrollTop = saved;
		} else if (selectedStepId) {
			scroller.scrollTop = 0;
		}
	}, [selectedNodeId, selectedStepId, inspectorTab]);

	// Reset label draft when selection changes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: Reset draft when selected node or step changes.
	useEffect(() => {
		setEditingLabel(false);
		setLabelDraft(selectedStep?.label ?? selectedNode?.label ?? "");
	}, [selectedNode?.id, selectedNode?.label, selectedStep?.entryId, selectedStep?.label]);

	if (!selectedNode) {
		if (!inSidePanelForExpanded) return null;
		return (
			<div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
				<GitFork className="size-7 text-muted-foreground/60" />
				<div className="space-y-1">
					<p className="text-sm font-medium text-foreground">{t("tree.selectNodePrompt")}</p>
					{snapshot && (
						<p className="text-xs text-muted-foreground">{t("tree.branchCount", { count: snapshot.branchCount })}</p>
					)}
				</div>
				<Button type="button" variant="outline" size="sm" onClick={() => setTreeExpanded(undefined)}>
					<Minimize2 className="size-3.5" />
					{t("tree.restoreToPanel")}
				</Button>
			</div>
		);
	}

	const canMutate = session.status === "idle" && !session.readOnly && !busy;
	const disabledReason = session.readOnly
		? t("tree.disabledReadOnly")
		: session.status !== "idle"
			? t("tree.disabledRunning")
			: undefined;

	const focusComposer = () => {
		requestAnimationFrame(() => {
			document.querySelector<HTMLTextAreaElement>("#argon-composer")?.focus();
		});
	};

	const finishMutation = (focusInput = false) => {
		if (inSidePanelForExpanded) {
			setTreeExpanded(undefined);
		} else {
			void loadTree(session.sessionId);
		}
		if (focusInput) focusComposer();
	};

	const handleJumpHere = async () => {
		if (!canMutate) return;
		setBusy(true);
		const targetId = selectedStep && selectedStep.kind !== "user" ? selectedStep.entryId : selectedNode.tailEntryId;
		const res = await navigateSessionTree(session.sessionId, {
			targetId,
			toLatestLeaf: false,
		});
		setBusy(false);
		if (res && !res.cancelled) finishMutation(false);
	};

	const handleBranchFromHere = async () => {
		if (!canMutate) return;
		setBusy(true);
		const targetId = selectedStep && selectedStep.kind !== "user" ? selectedStep.entryId : selectedNode.tailEntryId;
		const res = await navigateSessionTree(session.sessionId, {
			targetId,
			toLatestLeaf: false,
		});
		setBusy(false);
		if (res && !res.cancelled) finishMutation(true);
	};

	const handleEditAndBranch = async () => {
		if (!selectedNode.userEntryId || !canMutate) return;
		setBusy(true);
		const res = await navigateSessionTree(session.sessionId, {
			targetId: selectedNode.userEntryId,
			toLatestLeaf: false,
		});
		setBusy(false);
		if (res && !res.cancelled) finishMutation(true);
	};

	const handleCloneBranch = async () => {
		if (!canMutate) return;
		setBusy(true);
		await cloneBranch(session.sessionId, selectedNode.tailEntryId);
		setBusy(false);
		if (inSidePanelForExpanded) setTreeExpanded(undefined);
	};

	const handleSaveLabel = async (value: string) => {
		if (!canMutate) return;
		setBusy(true);
		const targetEntryId = selectedStep?.entryId ?? selectedNode.headEntryId;
		const ok = await setTreeEntryLabel(session.sessionId, targetEntryId, value);
		if (ok) {
			setEditingLabel(false);
			await loadTree(session.sessionId);
		}
		setBusy(false);
	};

	return (
		<aside aria-label={t("tree.inspector.title")} className="flex min-h-0 flex-1 select-text flex-col bg-background">
			<div className="flex items-center justify-between gap-2 border-b px-3.5 py-2.5">
				<div className="min-w-0">
					<div className="flex items-center gap-1.5 text-sm font-medium">
						{selectedStep ? (
							<span>{stepKindLabel(selectedStep.kind, t)}</span>
						) : selectedNode.kind === "compaction" ? (
							<span>{t("tree.milestone.compaction")}</span>
						) : selectedNode.kind === "branch_summary" ? (
							<span>{t("tree.milestone.branchSummary")}</span>
						) : (
							<span>{t("tree.inspector.turnTitle")}</span>
						)}
						{selectedNode.isActiveLeaf && !selectedStep && (
							<span className="rounded bg-primary/15 px-1.5 py-0.5 text-[10px] font-medium text-primary">
								{t("tree.currentBadge")}
							</span>
						)}
					</div>
					<p className="truncate font-mono text-[11px] text-muted-foreground">
						{selectedStep?.entryId ?? selectedNode.headEntryId}
					</p>
				</div>

				<div className="flex shrink-0 items-center gap-1">
					{showDockControls && (
						<fieldset
							aria-label={t("tree.dock.label")}
							className="flex items-center rounded-md border bg-muted/40 p-0.5"
						>
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								title={t("tree.dock.auto", {
									mode: resolvedDock === "right" ? t("tree.dock.right") : t("tree.dock.bottom"),
								})}
								aria-label={t("tree.dock.auto", {
									mode: resolvedDock === "right" ? t("tree.dock.right") : t("tree.dock.bottom"),
								})}
								aria-pressed={inspectorDock === "auto"}
								onClick={() => setInspectorDock("auto")}
								className={cn(
									"size-5 rounded-sm",
									inspectorDock === "auto" && "bg-background text-foreground shadow-2xs",
								)}
							>
								<Sparkles className="size-3" />
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								title={t("tree.dock.bottom")}
								aria-label={t("tree.dock.bottom")}
								aria-pressed={inspectorDock === "bottom"}
								onClick={() => setInspectorDock("bottom")}
								className={cn(
									"size-5 rounded-sm",
									inspectorDock === "bottom" && "bg-background text-foreground shadow-2xs",
								)}
							>
								<PanelBottom className="size-3" />
							</Button>
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								title={t("tree.dock.right")}
								aria-label={t("tree.dock.right")}
								aria-pressed={inspectorDock === "right"}
								onClick={() => setInspectorDock("right")}
								className={cn(
									"size-5 rounded-sm",
									inspectorDock === "right" && "bg-background text-foreground shadow-2xs",
								)}
							>
								<PanelRight className="size-3" />
							</Button>
						</fieldset>
					)}
					{inSidePanelForExpanded && (
						<Button
							type="button"
							variant="ghost"
							size="xs"
							title={t("tree.restoreToPanel")}
							onClick={() => setTreeExpanded(undefined)}
						>
							<Minimize2 className="size-3.5" />
							{t("tree.restoreToPanel")}
						</Button>
					)}
					<Button
						type="button"
						variant="ghost"
						size="icon-xs"
						aria-label={t("common.close")}
						onClick={() => {
							selectNode(undefined, undefined);
							setEditingLabel(false);
						}}
					>
						<X />
					</Button>
				</div>
			</div>

			{/* Action bar */}
			<div className="space-y-2 border-b bg-muted/25 px-3.5 py-2.5">
				<div className="flex flex-wrap gap-1.5">
					<Button
						type="button"
						size="xs"
						variant="default"
						disabled={!canMutate}
						title={disabledReason}
						onClick={() => void handleJumpHere()}
					>
						<Play className="size-3" />
						{t("tree.actions.jumpHere")}
					</Button>
					<Button
						type="button"
						size="xs"
						variant="outline"
						disabled={!canMutate}
						title={disabledReason}
						onClick={() => void handleBranchFromHere()}
					>
						<GitBranch className="size-3" />
						{t("tree.actions.branchHere")}
					</Button>
					{selectedNode.userEntryId && (
						<Button
							type="button"
							size="xs"
							variant="outline"
							disabled={!canMutate}
							title={disabledReason}
							onClick={() => void handleEditAndBranch()}
						>
							<Pencil className="size-3" />
							{t("tree.actions.editAndBranch")}
						</Button>
					)}
					<Button
						type="button"
						size="xs"
						variant="outline"
						disabled={!canMutate}
						title={disabledReason}
						onClick={() => {
							setLabelDraft(selectedStep?.label ?? selectedNode.label ?? "");
							setEditingLabel((v) => !v);
						}}
					>
						<Tag className="size-3" />
						{t("tree.actions.label")}
					</Button>
					<Button
						type="button"
						size="xs"
						variant="outline"
						disabled={!canMutate}
						title={disabledReason}
						onClick={() => void handleCloneBranch()}
					>
						<CopyPlus className="size-3" />
						{t("tree.actions.clone")}
					</Button>
				</div>

				{disabledReason && <p className="text-[11px] text-muted-foreground">{disabledReason}</p>}

				{editingLabel && (
					<div className="flex items-center gap-1.5 pt-1">
						<Input
							value={labelDraft}
							onChange={(e) => setLabelDraft(e.target.value)}
							placeholder={t("tree.labelPlaceholder")}
							className="h-7 text-xs"
							autoFocus
							onKeyDown={(e) => {
								if (e.nativeEvent.isComposing) return;
								if (e.key === "Enter") {
									e.preventDefault();
									void handleSaveLabel(labelDraft);
								} else if (e.key === "Escape") {
									e.preventDefault();
									e.stopPropagation();
									setEditingLabel(false);
								}
							}}
						/>
						<Button type="button" size="xs" disabled={!canMutate} onClick={() => void handleSaveLabel(labelDraft)}>
							{t("common.save")}
						</Button>
						{(selectedStep?.label ?? selectedNode.label) && (
							<Button
								type="button"
								size="xs"
								variant="ghost"
								disabled={!canMutate}
								onClick={() => void handleSaveLabel("")}
							>
								{t("tree.actions.clearLabel")}
							</Button>
						)}
					</div>
				)}
			</div>

			{/* Inspector tabs: Overview | Request */}
			<div className="flex border-b px-3.5" role="tablist">
				<button
					type="button"
					role="tab"
					aria-selected={inspectorTab === "overview"}
					onClick={() => setInspectorTab("overview")}
					className={cn(
						"border-b-2 px-2.5 py-2 text-xs font-medium transition-colors",
						inspectorTab === "overview"
							? "border-primary text-foreground"
							: "border-transparent text-muted-foreground hover:text-foreground",
					)}
				>
					{t("tree.inspector.overviewTab")}
				</button>
				<button
					type="button"
					role="tab"
					aria-selected={inspectorTab === "request"}
					onClick={() => setInspectorTab("request")}
					className={cn(
						"border-b-2 px-2.5 py-2 text-xs font-medium transition-colors",
						inspectorTab === "request"
							? "border-primary text-foreground"
							: "border-transparent text-muted-foreground hover:text-foreground",
					)}
				>
					{t("tree.inspector.requestTab")}
				</button>
			</div>

			<div ref={inspectorScrollRef} className="min-h-0 flex-1 overflow-y-auto p-3.5 text-xs">
				{inspectorTab === "overview" ? (
					<TreeOverviewTab
						snapshot={snapshot}
						node={selectedNode}
						step={selectedStep}
						onSelectStep={(entryId) => {
							if (entryId && !selectedStep && inspectorScrollRef.current) {
								overviewScrollTopRef.current.set(selectedNode.id, inspectorScrollRef.current.scrollTop);
							}
							selectNode(selectedNode.id, entryId);
						}}
					/>
				) : (
					<TreeRequestTab sessionId={session.sessionId} node={selectedNode} step={selectedStep} />
				)}
			</div>
		</aside>
	);
}

function TreeNodeCard({
	item,
	selected,
	selectedStepId,
	hoveredPath,
	onHover,
	onSelect,
	onToggleExpand,
}: {
	item: LayoutNode;
	selected: boolean;
	selectedStepId?: string;
	hoveredPath: boolean;
	onHover: (hover: boolean) => void;
	onSelect: (stepId?: string) => void;
	onToggleExpand: () => void;
}) {
	const { t } = useTranslation();
	const { node, x, y, width, height, expanded } = item;

	if (node.kind === "compaction" || node.kind === "branch_summary") {
		const isCompaction = node.kind === "compaction";
		return (
			<div
				data-tree-node
				role="treeitem"
				tabIndex={0}
				aria-selected={selected}
				style={{ left: x, top: y, width, height }}
				onMouseEnter={() => onHover(true)}
				onMouseLeave={() => onHover(false)}
				onClick={() => onSelect(undefined)}
				onKeyDown={(e) => {
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						onSelect(undefined);
					}
				}}
				className={cn(
					"absolute flex cursor-pointer items-center gap-1.5 rounded-full border px-3 text-xs shadow-xs transition-colors",
					"bg-background hover:bg-muted/60",
					selected
						? "border-primary ring-2 ring-primary/25"
						: node.isOnActivePath
							? "border-primary/60"
							: hoveredPath
								? "border-foreground/40"
								: "border-border",
				)}
			>
				{isCompaction ? (
					<Minimize2 className="size-3.5 shrink-0 text-muted-foreground" />
				) : (
					<RotateCcw className="size-3.5 shrink-0 text-muted-foreground" />
				)}
				<span className="min-w-0 flex-1 truncate font-medium">
					{isCompaction ? t("tree.milestone.compaction") : t("tree.milestone.branchSummary")}
				</span>
				{node.label && (
					<span className="max-w-16 truncate rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
						{node.label}
					</span>
				)}
				{node.isActiveLeaf && <span className="size-2 shrink-0 rounded-full bg-primary" />}
			</div>
		);
	}

	const title = node.userPreview ?? node.assistantPreview ?? t("tree.emptyTurn");
	const hasExpandableSteps = node.steps.length > 1;
	const contextTokens = nodeContextTokens(node);

	return (
		<div
			data-tree-node
			role="treeitem"
			tabIndex={0}
			aria-selected={selected}
			style={{ left: x, top: y, width, height }}
			onMouseEnter={() => onHover(true)}
			onMouseLeave={() => onHover(false)}
			onClick={() => onSelect(undefined)}
			onKeyDown={(e) => {
				if (e.target !== e.currentTarget) return;
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					onSelect(undefined);
				}
			}}
			className={cn(
				"absolute flex cursor-pointer flex-col overflow-hidden rounded-xl border bg-background shadow-xs transition-[border-color,box-shadow] hover:bg-muted/30",
				selected
					? "border-primary ring-2 ring-primary/25"
					: node.isOnActivePath
						? "border-primary/65"
						: hoveredPath
							? "border-foreground/40"
							: "border-border",
			)}
		>
			<div style={{ height: TREE_TURN_COMPACT_HEIGHT }} className="flex shrink-0 flex-col justify-between px-2.5 py-2">
				<div className="flex items-start justify-between gap-1.5">
					<p className="line-clamp-1 min-w-0 flex-1 text-xs font-medium text-foreground" title={title}>
						{title}
					</p>
					<div className="flex shrink-0 items-center gap-1">
						{node.label && (
							<span
								title={node.label}
								className="inline-flex max-w-16 items-center gap-0.5 truncate rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
							>
								<Bookmark className="size-2.5 shrink-0" />
								<span className="truncate">{node.label}</span>
							</span>
						)}
						{node.isActiveLeaf && (
							<span title={t("tree.currentBadge")} className="size-2 shrink-0 rounded-full bg-primary" />
						)}
					</div>
				</div>

				<div className="flex items-center justify-between gap-1.5 text-[11px] text-muted-foreground">
					<div className="flex min-w-0 items-center gap-1.5 truncate">
						{contextTokens !== undefined ? (
							<span className="tabular-nums" title={t("tree.usage.endContext")}>
								{formatTokens(contextTokens)}
							</span>
						) : node.assistantPreview && node.userPreview ? (
							<span className="truncate">{node.assistantPreview}</span>
						) : null}
						{node.isError && <span className="text-destructive">{t("tree.errorBadge")}</span>}
						{node.aborted && <span className="text-amber-600 dark:text-amber-400">{t("tree.abortedBadge")}</span>}
					</div>
					{hasExpandableSteps && (
						<button
							type="button"
							onClick={(e) => {
								e.stopPropagation();
								onToggleExpand();
							}}
							aria-label={expanded ? t("tree.collapseSteps") : t("tree.expandSteps")}
							title={expanded ? t("tree.collapseSteps") : t("tree.expandSteps")}
							className="inline-flex items-center rounded p-0.5 text-[10px] hover:bg-muted hover:text-foreground"
						>
							{expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
						</button>
					)}
				</div>
			</div>

			{expanded && (
				<div className="border-t bg-muted/20 px-1.5 py-1">
					{node.steps.map((step) => {
						const activeStep = selectedStepId === step.entryId;
						return (
							<button
								key={step.entryId}
								type="button"
								style={{ height: TREE_STEP_ROW_HEIGHT }}
								onClick={(e) => {
									e.stopPropagation();
									onSelect(step.entryId);
								}}
								className={cn(
									"flex w-full items-center gap-1.5 rounded px-1.5 text-left text-[11px] transition-colors",
									activeStep
										? "bg-primary/15 text-foreground"
										: "text-muted-foreground hover:bg-muted hover:text-foreground",
								)}
							>
								<StepKindIcon kind={step.kind} />
								<span className="min-w-0 flex-1 truncate">{step.preview}</span>
								{step.hasTrace && (
									<span title={t("tree.request.hasTrace")} className="size-1.5 shrink-0 rounded-full bg-emerald-500" />
								)}
								{step.usage?.totalTokens ? (
									<span className="shrink-0 font-mono text-[10px] tabular-nums">
										{formatTokens(step.usage.totalTokens)}
									</span>
								) : null}
							</button>
						);
					})}
				</div>
			)}
		</div>
	);
}

function StepKindIcon({ kind }: { kind: SessionTreeStep["kind"] }) {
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

function TreeOverviewTab({
	snapshot,
	node,
	step,
	onSelectStep,
}: {
	snapshot?: SessionTreeSnapshot;
	node: SessionTreeNode;
	step?: SessionTreeStep;
	onSelectStep: (entryId?: string) => void;
}) {
	const { t } = useTranslation();
	const pathStats = useMemo(() => (snapshot ? computePathStats(snapshot, node.id) : undefined), [snapshot, node.id]);

	if (step) {
		const stepText = step.fullText ?? step.preview;
		return (
			<div className="space-y-3">
				<div className="flex items-center justify-between gap-2">
					<button
						type="button"
						onClick={() => onSelectStep(undefined)}
						className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10"
					>
						<ArrowLeft className="size-3.5" />
						{t("tree.inspector.backToTurn")}
					</button>
					<div className="flex items-center gap-1">
						<span className="font-medium text-foreground">{stepKindLabel(step.kind, t)}</span>
						<CopyButton text={stepText} />
					</div>
				</div>

				{(step.model || step.label) && (
					<div className="flex flex-wrap gap-1.5">
						{step.model && <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px]">{step.model}</span>}
						{step.label && (
							<span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[11px] text-amber-700 dark:text-amber-300">
								{step.label}
							</span>
						)}
					</div>
				)}

				{step.toolNames && step.toolNames.length > 0 && (
					<div className="flex flex-wrap gap-1">
						{[
							...step.toolNames.reduce(
								(counts, name) => counts.set(name, (counts.get(name) ?? 0) + 1),
								new Map<string, number>(),
							),
						].map(([name, count]) => (
							<span key={name} className="rounded border bg-muted/40 px-1.5 py-0.5 font-mono text-[11px]">
								{count > 1 ? `${name} ×${count}` : name}
							</span>
						))}
					</div>
				)}

				{step.usage && (
					<UsageSummaryGrid
						usage={step.usage}
						contextTokens={step.usage.totalTokens > 0 ? step.usage.totalTokens : undefined}
					/>
				)}

				<div className="rounded-lg border bg-muted/20 p-2.5">
					<pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-foreground">
						{stepText}
					</pre>
				</div>
			</div>
		);
	}

	const userStep = node.steps.find((s) => s.kind === "user");
	const lastLlm = [...node.steps].reverse().find((s) => s.kind === "llm_call");
	const milestoneStep = node.kind === "compaction" || node.kind === "branch_summary" ? node.steps[0] : undefined;
	const userText = userStep ? (userStep.fullText ?? userStep.preview) : undefined;
	const responseText = (milestoneStep ?? lastLlm)?.fullText ?? (milestoneStep ?? lastLlm)?.preview;
	const contextTokens = nodeContextTokens(node);
	const contextDelta =
		contextTokens !== undefined && pathStats?.previousContextTokens !== undefined
			? contextTokens - pathStats.previousContextTokens
			: undefined;
	const showTurnStats = Boolean(
		node.totalUsage || contextTokens !== undefined || node.llmCallCount > 0 || node.toolCallCount > 0,
	);
	const showSessionStats = Boolean(
		pathStats &&
			pathStats.nodeCount > 1 &&
			(pathStats.usage || pathStats.llmCallCount > 0 || pathStats.toolCallCount > 0),
	);

	return (
		<div className="space-y-4">
			{node.label && (
				<div className="flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-amber-700 dark:text-amber-300">
					<Bookmark className="size-3.5 shrink-0" />
					<span className="font-medium">{node.label}</span>
				</div>
			)}

			{userStep && userText !== undefined && (
				<section className="space-y-1">
					<div className="flex items-center justify-between gap-2">
						<h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
							{t("tree.stepKind.user")}
						</h3>
						<CopyButton text={userText} />
					</div>
					<div className="max-h-48 overflow-y-auto rounded-lg border bg-muted/20 p-2.5">
						<p className="whitespace-pre-wrap break-words leading-relaxed text-foreground">{userText}</p>
					</div>
				</section>
			)}

			{(lastLlm || milestoneStep) && responseText !== undefined && (
				<section className="space-y-1">
					<div className="flex items-center justify-between gap-2">
						<h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
							{milestoneStep ? stepKindLabel(milestoneStep.kind, t) : t("tree.inspector.response")}
						</h3>
						<CopyButton text={responseText} />
					</div>
					<div className="max-h-48 overflow-y-auto rounded-lg border bg-muted/20 p-2.5">
						<p className="whitespace-pre-wrap break-words leading-relaxed text-foreground">{responseText}</p>
					</div>
				</section>
			)}

			{showTurnStats && (
				<section className="space-y-1.5">
					<div className="flex items-center justify-between gap-2">
						<h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
							{t("tree.inspector.turnStats")}
						</h3>
						{node.model && (
							<span className="truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
								{node.model}
							</span>
						)}
					</div>
					<UsageSummaryGrid
						usage={node.totalUsage}
						contextTokens={contextTokens}
						contextDelta={contextDelta}
						llmCallCount={node.llmCallCount}
						toolCallCount={node.toolCallCount}
					/>
				</section>
			)}

			{showSessionStats && pathStats && (
				<section className="space-y-1.5">
					<div className="flex items-center justify-between gap-2">
						<h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
							{t("tree.inspector.sessionStats")}
						</h3>
						{pathStats.turnCount > 0 && (
							<span className="text-[11px] tabular-nums text-muted-foreground">
								{t("tree.usage.turnsCount", { count: pathStats.turnCount })}
							</span>
						)}
					</div>
					<UsageSummaryGrid
						usage={pathStats.usage}
						llmCallCount={pathStats.llmCallCount}
						toolCallCount={pathStats.toolCallCount}
					/>
				</section>
			)}

			<section className="space-y-1.5">
				<h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
					{t("tree.inspector.steps", { count: node.steps.length })}
				</h3>
				<div className="space-y-1">
					{node.steps.map((s) => (
						<button
							key={s.entryId}
							type="button"
							onClick={() => onSelectStep(s.entryId)}
							className="flex w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors hover:bg-muted/50"
						>
							<StepKindIcon kind={s.kind} />
							<div className="min-w-0 flex-1">
								<div className="flex items-center justify-between gap-2">
									<span className="flex items-center gap-1.5 font-medium text-foreground">
										{stepKindLabel(s.kind, t)}
										{s.hasTrace && (
											<span title={t("tree.request.hasTrace")} className="size-1.5 rounded-full bg-emerald-500" />
										)}
									</span>
									{s.usage?.totalTokens ? (
										<span className="font-mono text-[10px] tabular-nums text-muted-foreground">
											{formatTokens(s.usage.totalTokens)}
										</span>
									) : null}
								</div>
								<p className="truncate text-[11px] text-muted-foreground">{s.preview}</p>
							</div>
						</button>
					))}
				</div>
			</section>
		</div>
	);
}

function UsageSummaryGrid({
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

function TreeRequestTab({
	sessionId,
	node,
	step,
}: {
	sessionId: string;
	node: SessionTreeNode;
	step?: SessionTreeStep;
}) {
	const { t } = useTranslation();
	const getEntryTrace = useApp((s) => s.getEntryTrace);
	const llmStep = step?.kind === "llm_call" ? step : [...node.steps].reverse().find((s) => s.kind === "llm_call");
	const entryId = llmStep?.entryId;

	const [scope, setScope] = useState<"all" | "turn">("all");
	const [state, setState] = useState<{ entryId?: string; trace: EntryTrace | null; loading: boolean }>({
		trace: null,
		loading: false,
	});

	useEffect(() => {
		if (!entryId) {
			setState({ entryId: undefined, trace: null, loading: false });
			return;
		}
		let cancelled = false;
		setState((prev) => ({
			entryId,
			trace: prev.entryId === entryId ? prev.trace : null,
			loading: true,
		}));
		void getEntryTrace(sessionId, entryId).then((trace) => {
			if (cancelled) return;
			setState({ entryId, trace, loading: false });
		});
		return () => {
			cancelled = true;
		};
	}, [getEntryTrace, sessionId, entryId]);

	if (!llmStep) {
		return (
			<div className="rounded-lg border border-dashed bg-muted/20 p-3.5 text-muted-foreground">
				{t("tree.request.noLlmCall")}
			</div>
		);
	}

	if (state.loading && !state.trace) {
		return <div className="py-6 text-center text-muted-foreground">{t("common.loading")}</div>;
	}

	const trace = state.entryId === llmStep.entryId ? state.trace : null;
	if (!trace) {
		return (
			<div className="space-y-3">
				<div className="rounded-lg border border-dashed bg-muted/20 p-3.5 text-muted-foreground">
					<p className="font-medium text-foreground">{t("tree.request.noTraceTitle")}</p>
					<p className="mt-1 leading-relaxed">{t("tree.request.noTraceDescription")}</p>
				</div>
				<div className="space-y-1.5 rounded-lg border p-2.5 text-[11px]">
					<div className="flex items-center justify-between gap-2">
						<span className="text-muted-foreground">Entry ID</span>
						<span className="truncate font-mono">{llmStep.entryId}</span>
					</div>
					{llmStep.model && (
						<div className="flex items-center justify-between gap-2">
							<span className="text-muted-foreground">{t("tree.request.model")}</span>
							<span className="truncate font-mono">{llmStep.model}</span>
						</div>
					)}
					{llmStep.usage && (
						<div className="flex items-center justify-between gap-2">
							<span className="text-muted-foreground">{t("tree.request.tokens")}</span>
							<span className="font-mono">{formatTokens(llmStep.usage.totalTokens)}</span>
						</div>
					)}
				</div>
			</div>
		);
	}

	const newMessages = trace.contextMessages.filter((m) => m.isNew);
	const allSegments = [
		{ key: "system", label: t("tree.request.systemPrompt"), chars: trace.breakdown.systemChars, color: "bg-sky-500" },
		{ key: "tools", label: t("tree.request.tools"), chars: trace.breakdown.toolsChars, color: "bg-amber-500" },
		{ key: "history", label: t("tree.request.history"), chars: trace.breakdown.historyChars, color: "bg-slate-400" },
		{
			key: "new",
			label: t("tree.request.newMessages"),
			chars: trace.breakdown.newMessagesChars,
			color: "bg-emerald-500",
		},
	];
	const segments = scope === "turn" ? allSegments.filter((s) => s.key === "new") : allSegments;
	const displayedTotalChars = scope === "turn" ? trace.breakdown.newMessagesChars : trace.breakdown.totalChars;
	const totalChars = Math.max(1, displayedTotalChars);

	return (
		<div className="space-y-3.5">
			{/* Request status & model */}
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

			{trace.usage && <UsageSummaryGrid usage={trace.usage} />}

			{/* Context size breakdown */}
			<section className="space-y-1.5 rounded-lg border p-2.5">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h3 className="text-[11px] font-medium text-foreground">{t("tree.request.breakdown")}</h3>
					<div className="flex items-center gap-2">
						<fieldset
							aria-label={t("tree.request.scopeLabel")}
							className="flex items-center rounded border bg-muted/40 p-0.5 text-[10px]"
						>
							<button
								type="button"
								aria-pressed={scope === "all"}
								onClick={() => setScope("all")}
								className={cn(
									"rounded-xs px-1.5 py-0.5 transition-colors",
									scope === "all"
										? "bg-background font-medium text-foreground shadow-2xs"
										: "text-muted-foreground hover:text-foreground",
								)}
							>
								{t("tree.request.scopeAll")}
							</button>
							<button
								type="button"
								aria-pressed={scope === "turn"}
								onClick={() => setScope("turn")}
								className={cn(
									"rounded-xs px-1.5 py-0.5 transition-colors",
									scope === "turn"
										? "bg-background font-medium text-foreground shadow-2xs"
										: "text-muted-foreground hover:text-foreground",
								)}
							>
								{t("tree.request.scopeTurn")}
							</button>
						</fieldset>
						<span className="font-mono text-[10px] tabular-nums text-muted-foreground">
							{t("tree.request.chars", { count: displayedTotalChars })}
						</span>
					</div>
				</div>
				<div className="flex h-2 w-full overflow-hidden rounded-full bg-muted">
					{segments.map((seg) =>
						seg.chars > 0 ? (
							<div
								key={seg.key}
								style={{ width: `${(seg.chars / totalChars) * 100}%` }}
								className={seg.color}
								title={`${seg.label}: ${formatNumber(seg.chars)}`}
							/>
						) : null,
					)}
				</div>
				<div className="grid grid-cols-2 gap-x-2 gap-y-1 pt-0.5 text-[11px]">
					{segments.map((seg) => (
						<div key={seg.key} className="flex items-center justify-between gap-1">
							<span className="flex items-center gap-1.5 truncate text-muted-foreground">
								<span className={cn("size-2 shrink-0 rounded-full", seg.color)} />
								<span className="truncate">{seg.label}</span>
							</span>
							<span className="shrink-0 font-mono text-[10px] tabular-nums">{formatNumber(seg.chars)}</span>
						</div>
					))}
				</div>
			</section>

			{/* New messages added in this request */}
			<TraceSection
				title={t("tree.request.newSection", { count: newMessages.length })}
				defaultOpen={newMessages.length > 0}
			>
				{newMessages.length === 0 ? (
					<p className="text-muted-foreground">{t("tree.request.noNewMessages")}</p>
				) : (
					<div className="space-y-1.5">
						{newMessages.map((msg) => (
							<TraceMessageCard key={msg.index} message={msg} />
						))}
					</div>
				)}
			</TraceSection>

			{/* System prompt */}
			{trace.systemPrompt && (
				<TraceSection
					title={`${t("tree.request.systemPrompt")} (${formatNumber(trace.breakdown.systemChars)})`}
					action={<CopyButton text={trace.systemPrompt} />}
				>
					<pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded border bg-muted/20 p-2 font-mono text-[11px] leading-relaxed">
						{trace.systemPrompt}
					</pre>
				</TraceSection>
			)}

			{/* Tools */}
			{trace.tools.length > 0 && (
				<TraceSection
					title={t("tree.request.toolsSection", {
						count: trace.tools.length,
						chars: formatNumber(trace.breakdown.toolsChars),
					})}
				>
					<div className="space-y-1">
						{trace.tools.map((tool) => (
							<div key={tool.name} className="rounded border bg-muted/20 px-2 py-1.5">
								<div className="flex items-center justify-between gap-2">
									<span className="font-mono text-[11px] font-medium text-foreground">{tool.name}</span>
									<span className="font-mono text-[10px] tabular-nums text-muted-foreground">
										{t("tree.request.chars", { count: tool.schemaChars })}
									</span>
								</div>
								{tool.description && (
									<p className="mt-0.5 line-clamp-2 text-[11px] text-muted-foreground">{tool.description}</p>
								)}
							</div>
						))}
					</div>
				</TraceSection>
			)}

			{/* Full context messages */}
			<TraceSection title={t("tree.request.allMessagesSection", { count: trace.contextMessages.length })}>
				<div className="space-y-1.5">
					{trace.contextMessages.map((msg) => (
						<TraceMessageCard key={msg.index} message={msg} />
					))}
				</div>
			</TraceSection>

			{/* Raw payload & headers */}
			{(trace.payloadJson || trace.responseHeaders) && (
				<TraceSection
					title={t("tree.request.rawPayload")}
					action={trace.payloadJson ? <CopyButton text={trace.payloadJson} /> : undefined}
				>
					<div className="space-y-2">
						{trace.responseHeaders && (
							<div className="rounded border bg-muted/20 p-2 font-mono text-[10px]">
								<div className="mb-1 font-sans text-[11px] font-medium text-muted-foreground">
									{t("tree.request.responseHeaders")}
								</div>
								{Object.entries(trace.responseHeaders).map(([k, v]) => (
									<div key={k} className="flex gap-1.5 break-all">
										<span className="text-muted-foreground">{k}:</span>
										<span>{v}</span>
									</div>
								))}
							</div>
						)}
						{trace.payloadTruncated && (
							<p className="text-[11px] text-amber-600 dark:text-amber-400">{t("tree.request.truncated")}</p>
						)}
						{trace.payloadJson && (
							<pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded border bg-muted/20 p-2 font-mono text-[10px] leading-relaxed">
								{trace.payloadJson}
							</pre>
						)}
					</div>
				</TraceSection>
			)}
		</div>
	);
}

function TraceSection({
	title,
	defaultOpen = false,
	action,
	children,
}: {
	title: string;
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
					onClick={() => setOpen((v) => !v)}
					className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[11px] font-medium text-foreground"
				>
					{open ? <ChevronDown className="size-3.5 shrink-0" /> : <ChevronRight className="size-3.5 shrink-0" />}
					<span className="truncate">{title}</span>
				</button>
				{action}
			</div>
			{open && <div className="border-t p-2">{children}</div>}
		</section>
	);
}

function TraceMessageCard({ message }: { message: EntryTrace["contextMessages"][number] }) {
	const { t } = useTranslation();
	const [expanded, setExpanded] = useState(false);
	const canExpand = Boolean(message.fullText && message.fullText.length > message.preview.length);
	return (
		<div className="rounded border bg-muted/20 p-2">
			<div className="flex items-center justify-between gap-1.5">
				<div className="flex items-center gap-1.5">
					<span className="font-mono text-[10px] text-muted-foreground">#{message.index + 1}</span>
					<span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-foreground">
						{message.role}
					</span>
					{message.isNew && (
						<span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
							{t("tree.request.newBadge")}
						</span>
					)}
				</div>
				<div className="flex items-center gap-1">
					<span className="font-mono text-[10px] tabular-nums text-muted-foreground">
						{t("tree.request.chars", { count: message.chars })}
					</span>
					<CopyButton text={message.fullText ?? message.preview} />
				</div>
			</div>
			<p className="mt-1 whitespace-pre-wrap break-words text-[11px] leading-relaxed text-foreground/90">
				{expanded ? (message.fullText ?? message.preview) : message.preview}
			</p>
			{canExpand && (
				<button
					type="button"
					onClick={() => setExpanded((v) => !v)}
					className="mt-1 text-[10px] text-primary hover:underline"
				>
					{expanded ? t("tree.request.showLess") : t("tree.request.showMore")}
				</button>
			)}
		</div>
	);
}
