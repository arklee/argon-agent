import type { EntryTrace, SessionState, SessionTreeNode, SessionTreeSnapshot, SessionTreeStep } from "@argon/shared";
import {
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
	Pencil,
	Play,
	RotateCcw,
	Scan,
	Tag,
	Wrench,
	X,
	ZoomIn,
	ZoomOut,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";
import { useSidePanel } from "@/stores/side-panel";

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
	const setTreeExpanded = useSidePanel((s) => s.setTreeExpanded);

	if (!activeSessionId || !session) {
		return (
			<div className="flex flex-1 items-center justify-center p-4 text-center text-sm text-muted-foreground">
				{t("tree.empty")}
			</div>
		);
	}

	if (treeExpandedSessionId === session.sessionId) {
		return (
			<div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
				<GitFork className="size-7 text-muted-foreground/60" />
				<p className="text-sm text-muted-foreground">{t("tree.expandedNotice")}</p>
				<Button type="button" variant="outline" size="sm" onClick={() => setTreeExpanded(undefined)}>
					<Minimize2 className="size-3.5" />
					{t("tree.restoreToPanel")}
				</Button>
			</div>
		);
	}

	return (
		<SessionTreeView session={session} expanded={false} onToggleExpand={() => setTreeExpanded(session.sessionId)} />
	);
}

export function SessionTreeView({
	session,
	expanded,
	onToggleExpand,
	onExitExpanded,
}: {
	session: SessionState;
	expanded: boolean;
	onToggleExpand: () => void;
	onExitExpanded?: () => void;
}) {
	const { t } = useTranslation();
	const getSessionTree = useApp((s) => s.getSessionTree);
	const navigateSessionTree = useApp((s) => s.navigateSessionTree);
	const setTreeEntryLabel = useApp((s) => s.setTreeEntryLabel);
	const cloneBranch = useApp((s) => s.cloneBranch);

	const [snapshot, setSnapshot] = useState<SessionTreeSnapshot>();
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
	const [selectedNodeId, setSelectedNodeId] = useState<string>();
	const [selectedStepId, setSelectedStepId] = useState<string>();
	const [hoveredNodeId, setHoveredNodeId] = useState<string>();
	const [inspectorTab, setInspectorTab] = useState<"overview" | "request">("overview");
	const [editingLabel, setEditingLabel] = useState(false);
	const [labelDraft, setLabelDraft] = useState("");
	const [transform, setTransform] = useState({ x: 40, y: 40, scale: 1 });

	const viewportRef = useRef<HTMLDivElement>(null);
	const dragRef = useRef<{
		pointerId: number;
		startX: number;
		startY: number;
		originX: number;
		originY: number;
		moved: boolean;
	} | null>(null);
	const initializedSessionRef = useRef<string | undefined>(undefined);

	const reloadTree = useCallback(async () => {
		const next = await getSessionTree(session.sessionId);
		if (next) setSnapshot(next);
		setLoading(false);
		return next;
	}, [getSessionTree, session.sessionId]);

	// Reload when session switches or transcript updates (e.g. turn finishes or branch switches).
	// biome-ignore lint/correctness/useExhaustiveDependencies: Reload when status or item count changes.
	useEffect(() => {
		let cancelled = false;
		setLoading((prev) => (snapshot?.sessionId === session.sessionId ? prev : true));
		void getSessionTree(session.sessionId).then((next) => {
			if (cancelled) return;
			if (next) setSnapshot(next);
			setLoading(false);
		});
		return () => {
			cancelled = true;
		};
	}, [getSessionTree, session.sessionId, session.status, session.items.length, snapshot?.sessionId]);

	const layout = useMemo(
		() => (snapshot ? layoutSessionTree(snapshot, expandedIds) : undefined),
		[snapshot, expandedIds],
	);

	const hoveredAncestors = useMemo(
		() => (snapshot && hoveredNodeId ? ancestorIdsOf(snapshot, hoveredNodeId) : new Set<string>()),
		[snapshot, hoveredNodeId],
	);

	const selectedNode = useMemo(() => snapshot?.nodes.find((n) => n.id === selectedNodeId), [snapshot, selectedNodeId]);

	const selectedStep = useMemo(
		() => selectedNode?.steps.find((s) => s.entryId === selectedStepId),
		[selectedNode, selectedStepId],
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

	// Native wheel listener so ctrl/meta+wheel can prevent browser page zoom cleanly.
	useEffect(() => {
		const vp = viewportRef.current;
		if (!vp) return;
		const onWheel = (e: WheelEvent) => {
			e.preventDefault();
			if (e.ctrlKey || e.metaKey) {
				const rect = vp.getBoundingClientRect();
				const pointerX = e.clientX - rect.left;
				const pointerY = e.clientY - rect.top;
				const factor = Math.exp(-e.deltaY * 0.008);
				setTransform((prev) => {
					const nextScale = clampScale(prev.scale * factor);
					const ratio = nextScale / prev.scale;
					return {
						scale: nextScale,
						x: pointerX - (pointerX - prev.x) * ratio,
						y: pointerY - (pointerY - prev.y) * ratio,
					};
				});
			} else {
				setTransform((prev) => ({
					...prev,
					x: prev.x - e.deltaX,
					y: prev.y - e.deltaY,
				}));
			}
		};
		vp.addEventListener("wheel", onWheel, { passive: false });
		return () => vp.removeEventListener("wheel", onWheel);
	}, []);

	// Escape closes inspector first, or exits expanded main view.
	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.isComposing) return;
			if (editingLabel) {
				setEditingLabel(false);
				return;
			}
			if (selectedNodeId) {
				setSelectedNodeId(undefined);
				setSelectedStepId(undefined);
				return;
			}
			if (expanded) onExitExpanded?.();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [editingLabel, selectedNodeId, expanded, onExitExpanded]);

	const toggleExpanded = (nodeId: string) => {
		setExpandedIds((prev) => {
			const next = new Set(prev);
			if (next.has(nodeId)) next.delete(nodeId);
			else next.add(nodeId);
			return next;
		});
	};

	const selectNode = (node: SessionTreeNode, stepId?: string) => {
		setSelectedNodeId(node.id);
		setSelectedStepId(stepId);
		setEditingLabel(false);
		const targetStep = stepId ? node.steps.find((s) => s.entryId === stepId) : undefined;
		setLabelDraft(targetStep?.label ?? node.label ?? "");
	};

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

	const handleJumpHere = async () => {
		if (!selectedNode || !canMutate) return;
		setBusy(true);
		const toLatestLeaf = !selectedNode.isOnActivePath && selectedNode.childIds.length > 0;
		const res = await navigateSessionTree(session.sessionId, {
			targetId: selectedNode.tailEntryId,
			toLatestLeaf,
		});
		setBusy(false);
		if (res && !res.cancelled) {
			if (expanded) onExitExpanded?.();
			else void reloadTree();
		}
	};

	const handleBranchFromHere = async () => {
		if (!selectedNode || !canMutate) return;
		setBusy(true);
		const targetId = selectedStep && selectedStep.kind !== "user" ? selectedStep.entryId : selectedNode.tailEntryId;
		const res = await navigateSessionTree(session.sessionId, {
			targetId,
			toLatestLeaf: false,
		});
		setBusy(false);
		if (res && !res.cancelled) {
			if (expanded) onExitExpanded?.();
			else void reloadTree();
			focusComposer();
		}
	};

	const handleEditAndBranch = async () => {
		if (!selectedNode?.userEntryId || !canMutate) return;
		setBusy(true);
		const res = await navigateSessionTree(session.sessionId, {
			targetId: selectedNode.userEntryId,
			toLatestLeaf: false,
		});
		setBusy(false);
		if (res && !res.cancelled) {
			if (expanded) onExitExpanded?.();
			else void reloadTree();
			focusComposer();
		}
	};

	const handleCloneBranch = async () => {
		if (!selectedNode || !canMutate) return;
		setBusy(true);
		await cloneBranch(session.sessionId, selectedNode.tailEntryId);
		setBusy(false);
		if (expanded) onExitExpanded?.();
	};

	const handleSaveLabel = async (value: string) => {
		if (!selectedNode || !canMutate) return;
		setBusy(true);
		const targetEntryId = selectedStep?.entryId ?? selectedNode.headEntryId;
		const ok = await setTreeEntryLabel(session.sessionId, targetEntryId, value);
		if (ok) {
			setEditingLabel(false);
			await reloadTree();
		}
		setBusy(false);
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
					<Button variant="outline" size="sm" onClick={onToggleExpand}>
						<Minimize2 className="size-3.5" />
						{t("tree.restoreToPanel")}
					</Button>
				)}
			</div>
		);
	}

	return (
		<div className="@container/tree flex min-h-0 flex-1 flex-col overflow-hidden @3xl/tree:flex-row">
			{/* Mind-map canvas */}
			<div
				ref={viewportRef}
				className="relative min-h-0 min-w-0 flex-1 select-none overflow-hidden bg-[radial-gradient(color-mix(in_oklch,var(--border),transparent_40%)_1px,transparent_1px)] [background-size:20px_20px]"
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
						setSelectedNodeId(undefined);
						setSelectedStepId(undefined);
						setEditingLabel(false);
					}
				}}
				onPointerCancel={() => {
					dragRef.current = null;
				}}
			>
				{/* Top-left status & back bar */}
				<div
					data-tree-controls
					className="absolute top-3 left-3 z-10 flex items-center gap-2 rounded-lg border bg-background/90 px-2.5 py-1.5 text-xs shadow-sm backdrop-blur"
				>
					<GitBranch className="size-3.5 text-primary" />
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
						onClick={onToggleExpand}
					>
						{expanded ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
						<span className="hidden @lg/tree:inline">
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
							onSelect={(stepId) => selectNode(item.node, stepId)}
							onToggleExpand={() => toggleExpanded(item.node.id)}
						/>
					))}
				</div>
			</div>

			{/* Slide-out Inspector drawer (bottom when narrow, right when wide) */}
			{selectedNode && (
				<aside
					aria-label={t("tree.inspector.title")}
					className="flex h-[46%] min-h-56 max-h-96 shrink-0 flex-col border-t bg-background @3xl/tree:h-auto @3xl/tree:max-h-none @3xl/tree:w-88 @3xl/tree:border-t-0 @3xl/tree:border-l @5xl/tree:w-96"
				>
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
						<Button
							type="button"
							variant="ghost"
							size="icon-xs"
							aria-label={t("common.close")}
							onClick={() => {
								setSelectedNodeId(undefined);
								setSelectedStepId(undefined);
								setEditingLabel(false);
							}}
						>
							<X />
						</Button>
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

					{/* Inspector tabs: Overview | Request (Phase 2 slot) */}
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

					<div className="min-h-0 flex-1 overflow-y-auto p-3.5 text-xs">
						{inspectorTab === "overview" ? (
							<TreeOverviewTab
								node={selectedNode}
								step={selectedStep}
								onSelectStep={(entryId) => setSelectedStepId(entryId)}
							/>
						) : (
							<TreeRequestTab sessionId={session.sessionId} node={selectedNode} step={selectedStep} />
						)}
					</div>
				</aside>
			)}
		</div>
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
						{node.toolCallCount > 0 && (
							<span className="inline-flex items-center gap-0.5 tabular-nums">
								<Wrench className="size-2.5" />
								{node.toolCallCount}
							</span>
						)}
						{node.totalUsage?.totalTokens ? (
							<span className="tabular-nums">{formatTokens(node.totalUsage.totalTokens)}</span>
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
							className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[10px] hover:bg-muted hover:text-foreground"
						>
							<span className="tabular-nums">{node.steps.length}</span>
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
	node,
	step,
	onSelectStep,
}: {
	node: SessionTreeNode;
	step?: SessionTreeStep;
	onSelectStep: (entryId?: string) => void;
}) {
	const { t } = useTranslation();

	if (step) {
		return (
			<div className="space-y-3">
				<div className="flex items-center justify-between gap-2">
					<span className="font-medium text-foreground">{stepKindLabel(step.kind, t)}</span>
					<button
						type="button"
						onClick={() => onSelectStep(undefined)}
						className="text-[11px] text-primary hover:underline"
					>
						{t("tree.inspector.backToTurn")}
					</button>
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

				{step.usage && <UsageSummaryGrid usage={step.usage} />}

				<div className="rounded-lg border bg-muted/20 p-2.5">
					<pre className="whitespace-pre-wrap break-words font-sans text-xs leading-relaxed text-foreground">
						{step.fullText ?? step.preview}
					</pre>
				</div>
			</div>
		);
	}

	const userStep = node.steps.find((s) => s.kind === "user");
	const lastLlm = [...node.steps].reverse().find((s) => s.kind === "llm_call");
	const milestoneStep = node.kind === "compaction" || node.kind === "branch_summary" ? node.steps[0] : undefined;

	return (
		<div className="space-y-4">
			{node.label && (
				<div className="flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-amber-700 dark:text-amber-300">
					<Bookmark className="size-3.5 shrink-0" />
					<span className="font-medium">{node.label}</span>
				</div>
			)}

			{userStep && (
				<section className="space-y-1">
					<h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
						{t("tree.stepKind.user")}
					</h3>
					<div className="rounded-lg border bg-muted/20 p-2.5">
						<p className="whitespace-pre-wrap break-words leading-relaxed text-foreground">
							{userStep.fullText ?? userStep.preview}
						</p>
					</div>
				</section>
			)}

			{(lastLlm || milestoneStep) && (
				<section className="space-y-1">
					<h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
						{milestoneStep ? stepKindLabel(milestoneStep.kind, t) : t("tree.inspector.response")}
					</h3>
					<div className="rounded-lg border bg-muted/20 p-2.5">
						<p className="whitespace-pre-wrap break-words leading-relaxed text-foreground">
							{(milestoneStep ?? lastLlm)?.fullText ?? (milestoneStep ?? lastLlm)?.preview}
						</p>
					</div>
				</section>
			)}

			{node.totalUsage && (
				<section className="space-y-1.5">
					<h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
						{t("tree.inspector.usage")}
					</h3>
					<UsageSummaryGrid usage={node.totalUsage} />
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

function UsageSummaryGrid({ usage }: { usage: NonNullable<SessionTreeNode["totalUsage"]> }) {
	const { t } = useTranslation();
	return (
		<div className="grid grid-cols-2 gap-1.5 rounded-lg border bg-muted/20 p-2 font-mono text-[11px] tabular-nums">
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
				<span>{formatTokens(usage.cacheRead)}</span>
			</div>
			<div>
				<span className="text-muted-foreground">{t("tree.usage.cost")}: </span>
				<span>{formatCurrency(usage.costTotal)}</span>
			</div>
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
	const totalChars = Math.max(1, trace.breakdown.totalChars);
	const segments = [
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
				<div className="flex items-center justify-between">
					<h3 className="text-[11px] font-medium text-foreground">{t("tree.request.breakdown")}</h3>
					<span className="font-mono text-[10px] tabular-nums text-muted-foreground">
						{t("tree.request.chars", { count: trace.breakdown.totalChars })}
					</span>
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
				<span className="font-mono text-[10px] tabular-nums text-muted-foreground">
					{t("tree.request.chars", { count: message.chars })}
				</span>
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
