import type { SessionState, SessionTreeSnapshot } from "@argon/shared";
import { ArrowLeft, CopyPlus, GitBranch, Link2, Pencil, Play, Tag, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SessionContextCard } from "@/components/inspector/SessionContextCard";
import {
	LlmCallDetail,
	StepKindIcon,
	stepKindLabel,
	ToolCallDetail,
	TurnTimeline,
	UsageSummaryGrid,
} from "@/components/SessionTreeDetails";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { relativeTime } from "@/lib/format";
import { computeSessionTrajectoryStats, latestLeafOf } from "@/lib/trajectory";
import { computePathStats, nodeContextTokens } from "@/lib/tree-stats";
import { buildTurnTimeline, findToolCall } from "@/lib/tree-steps";
import { useApp } from "@/stores/app";
import { useSidePanel } from "@/stores/side-panel";
import { useTreeView } from "@/stores/tree-view";

/**
 * Node / step inspector.
 * - `mode="drawer"`: slides inside the narrow side panel with a Back button.
 * - `mode="sidebar"`: persistent right-hand inspector while the trajectory view is expanded in the main area.
 */
export function StepDetailDrawer({
	session,
	snapshot,
	mode,
}: {
	session: SessionState;
	snapshot: SessionTreeSnapshot | undefined;
	mode: "drawer" | "sidebar";
}) {
	const { t } = useTranslation();
	const selectedNodeId = useTreeView((s) => s.selectedNodeId);
	const selectedStepId = useTreeView((s) => s.selectedStepId);
	const selectedToolCallId = useTreeView((s) => s.selectedToolCallId);
	const selectNode = useTreeView((s) => s.selectNode);
	const clearSelection = useTreeView((s) => s.clearSelection);
	const loadTree = useTreeView((s) => s.loadTree);
	const requestScrollChat = useTreeView((s) => s.requestScrollChat);

	const setTreeExpanded = useSidePanel((s) => s.setTreeExpanded);
	const navigateSessionTree = useApp((s) => s.navigateSessionTree);
	const setTreeEntryLabel = useApp((s) => s.setTreeEntryLabel);
	const cloneBranch = useApp((s) => s.cloneBranch);

	const [editingLabel, setEditingLabel] = useState(false);
	const [labelDraft, setLabelDraft] = useState("");
	const [busy, setBusy] = useState(false);

	const selectedNode = useMemo(() => {
		if (!snapshot || !selectedNodeId) return undefined;
		return snapshot.nodes.find((n) => n.id === selectedNodeId);
	}, [snapshot, selectedNodeId]);

	const selectedStep = useMemo(() => {
		if (!selectedNode || !selectedStepId) return undefined;
		return selectedNode.steps.find((s) => s.entryId === selectedStepId);
	}, [selectedNode, selectedStepId]);

	const turnTimeline = useMemo(() => (selectedNode ? buildTurnTimeline(selectedNode.steps) : []), [selectedNode]);

	const selectedLlmCalls = useMemo(() => {
		if (selectedStep?.kind !== "llm_call") return [];
		const item = turnTimeline.find((entry) => entry.type === "llm" && entry.step.entryId === selectedStep.entryId);
		return item?.type === "llm" ? item.calls : [];
	}, [selectedStep, turnTimeline]);

	const selectedToolCall = useMemo(() => {
		if (!selectedNode || !selectedToolCallId) return undefined;
		return findToolCall(selectedNode.steps, { toolCallId: selectedToolCallId });
	}, [selectedNode, selectedToolCallId]);

	const sessionStats = useMemo(() => computeSessionTrajectoryStats(snapshot), [snapshot]);

	const pathStats = useMemo(() => {
		if (!snapshot || !selectedNode) return undefined;
		return computePathStats(snapshot, selectedNode.id);
	}, [snapshot, selectedNode]);

	const prevScopeRef = useRef<string>("");
	const labelScope = `${selectedNode?.id ?? ""}\0${selectedStep?.entryId ?? ""}`;
	const initialLabel = selectedStep?.label ?? selectedNode?.label ?? "";
	useEffect(() => {
		if (prevScopeRef.current !== labelScope) {
			prevScopeRef.current = labelScope;
			setEditingLabel(false);
		}
		setLabelDraft(initialLabel);
	}, [labelScope, initialLabel]);

	if (!selectedNode) {
		if (mode === "sidebar") {
			return (
				<div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
					<SessionContextCard session={session} stats={sessionStats} alwaysExpanded />
					<div className="flex flex-1 flex-col items-center justify-center gap-1 p-6 text-center text-xs text-muted-foreground">
						<p className="font-medium text-foreground/80">{t("inspector.selectStepPrompt")}</p>
						<p>{t("inspector.selectStepHint")}</p>
					</div>
				</div>
			);
		}
		return null;
	}

	const isRunning = session.status === "running" || session.compacting;
	const mutationsDisabled = session.readOnly || isRunning || busy;
	const byId = new Map(snapshot?.nodes.map((n) => [n.id, n]) ?? []);
	const hasChildren = selectedNode.childIds.length > 0;
	const jumpTargetId =
		!selectedNode.isOnActivePath && hasChildren ? latestLeafOf(byId, selectedNode.id) : selectedNode.tailEntryId;

	const finishNavigation = () => {
		if (useSidePanel.getState().treeExpandedSessionId === session.sessionId) {
			setTreeExpanded(undefined);
		}
	};

	const handleJump = async () => {
		if (mutationsDisabled) return;
		setBusy(true);
		try {
			const res = await navigateSessionTree(session.sessionId, { targetId: jumpTargetId });
			if (res && !res.cancelled) {
				await loadTree(session.sessionId);
				finishNavigation();
			}
		} finally {
			setBusy(false);
		}
	};

	const handleBranchFromHere = async () => {
		if (mutationsDisabled) return;
		setBusy(true);
		try {
			const res = await navigateSessionTree(session.sessionId, { targetId: selectedNode.tailEntryId });
			if (res && !res.cancelled) {
				await loadTree(session.sessionId);
				finishNavigation();
			}
		} finally {
			setBusy(false);
		}
	};

	const handleEditAndBranch = async () => {
		if (mutationsDisabled || !selectedNode.userEntryId) return;
		setBusy(true);
		try {
			const res = await navigateSessionTree(session.sessionId, { targetId: selectedNode.userEntryId });
			if (res && !res.cancelled) {
				await loadTree(session.sessionId);
				finishNavigation();
			}
		} finally {
			setBusy(false);
		}
	};

	const handleClone = async () => {
		if (busy) return;
		setBusy(true);
		try {
			await cloneBranch(session.sessionId, selectedNode.tailEntryId);
			finishNavigation();
		} finally {
			setBusy(false);
		}
	};

	const handleSaveLabel = async () => {
		if (mutationsDisabled) return;
		const targetEntryId = selectedStep?.entryId ?? selectedNode.headEntryId;
		setBusy(true);
		try {
			const ok = await setTreeEntryLabel(session.sessionId, targetEntryId, labelDraft.trim() || undefined);
			if (ok) {
				setEditingLabel(false);
				await loadTree(session.sessionId);
			}
		} finally {
			setBusy(false);
		}
	};

	const contextTokens = nodeContextTokens(selectedNode);
	const contextDelta =
		contextTokens !== undefined && pathStats?.previousContextTokens !== undefined
			? contextTokens - pathStats.previousContextTokens
			: undefined;

	const nodeTitle =
		selectedNode.kind === "compaction"
			? t("tree.milestone.compaction")
			: selectedNode.kind === "branch_summary"
				? t("tree.milestone.branchSummary")
				: (selectedNode.userPreview ?? selectedNode.assistantPreview ?? t("tree.emptyTurn"));

	const headerTitle = selectedToolCall
		? selectedToolCall.call.name
		: selectedStep
			? stepKindLabel(selectedStep.kind, t)
			: nodeTitle;

	return (
		<div className="flex min-h-0 flex-1 flex-col bg-background">
			<div className="flex items-center gap-1.5 border-b px-3 py-2">
				{mode === "drawer" ? (
					<Button
						variant="ghost"
						size="icon-xs"
						onClick={clearSelection}
						aria-label={t("inspector.backToList")}
						title={t("inspector.backToList")}
					>
						<ArrowLeft />
					</Button>
				) : selectedStep || selectedToolCall ? (
					<Button
						variant="ghost"
						size="icon-xs"
						onClick={() => selectNode(selectedNode.id)}
						aria-label={t("tree.inspector.backToTurn")}
						title={t("tree.inspector.backToTurn")}
					>
						<ArrowLeft />
					</Button>
				) : null}
				<div className="min-w-0 flex-1">
					<div className="flex items-center gap-1.5 truncate text-xs font-medium">
						{selectedStep && <StepKindIcon kind={selectedStep.kind} />}
						<span className="truncate">{headerTitle}</span>
					</div>
					{selectedNode.timestamp > 0 && (
						<div className="text-[10px] text-muted-foreground tabular-nums">
							{relativeTime(selectedNode.timestamp)}
							{selectedNode.model ? ` · ${selectedNode.model}` : ""}
						</div>
					)}
				</div>
				{mode === "sidebar" && (
					<Button
						variant="ghost"
						size="icon-xs"
						onClick={clearSelection}
						aria-label={t("common.close")}
						title={t("common.close")}
					>
						<X />
					</Button>
				)}
			</div>

			<div className="flex flex-wrap items-center gap-1 border-b bg-muted/15 px-3 py-1.5">
				{selectedNode.isOnActivePath && (
					<Button
						variant="outline"
						size="xs"
						className="h-6 gap-1 px-2 text-[11px]"
						onClick={() => {
							requestScrollChat(session.sessionId, selectedNode.entryIds);
							finishNavigation();
						}}
					>
						<Link2 className="size-3" />
						<span>{t("inspector.locateInChat")}</span>
					</Button>
				)}
				{!session.readOnly && (
					<>
						{(!selectedNode.isActiveLeaf || !selectedNode.isOnActivePath) && (
							<Button
								variant="outline"
								size="xs"
								className="h-6 gap-1 px-2 text-[11px]"
								disabled={mutationsDisabled}
								onClick={() => void handleJump()}
							>
								<Play className="size-3" />
								<span>{t("tree.actions.jumpHere")}</span>
							</Button>
						)}
						<Button
							variant="outline"
							size="xs"
							className="h-6 gap-1 px-2 text-[11px]"
							disabled={mutationsDisabled}
							onClick={() => void handleBranchFromHere()}
						>
							<GitBranch className="size-3" />
							<span>{t("tree.actions.branchHere")}</span>
						</Button>
						{selectedNode.userEntryId && (
							<Button
								variant="outline"
								size="xs"
								className="h-6 gap-1 px-2 text-[11px]"
								disabled={mutationsDisabled}
								onClick={() => void handleEditAndBranch()}
							>
								<Pencil className="size-3" />
								<span>{t("tree.actions.editAndBranch")}</span>
							</Button>
						)}
						<Button
							variant="outline"
							size="xs"
							className="h-6 gap-1 px-2 text-[11px]"
							disabled={mutationsDisabled}
							onClick={() => setEditingLabel((v) => !v)}
						>
							<Tag className="size-3" />
							<span>{t("tree.actions.label")}</span>
						</Button>
					</>
				)}
				<Button
					variant="outline"
					size="xs"
					className="h-6 gap-1 px-2 text-[11px]"
					disabled={busy}
					onClick={() => void handleClone()}
				>
					<CopyPlus className="size-3" />
					<span>{t("tree.actions.clone")}</span>
				</Button>
			</div>

			{editingLabel && (
				<div className="flex items-center gap-1.5 border-b bg-muted/20 px-3 py-2">
					<Input
						value={labelDraft}
						onChange={(e) => setLabelDraft(e.target.value)}
						onKeyDown={(e) => {
							if (e.nativeEvent.isComposing) return;
							if (e.key === "Enter") void handleSaveLabel();
							if (e.key === "Escape") setEditingLabel(false);
						}}
						placeholder={t("tree.labelPlaceholder")}
						className="h-7 text-xs"
						autoFocus
					/>
					<Button size="xs" disabled={mutationsDisabled} onClick={() => void handleSaveLabel()}>
						{t("common.save")}
					</Button>
					<Button variant="ghost" size="xs" onClick={() => setEditingLabel(false)}>
						{t("common.cancel")}
					</Button>
				</div>
			)}

			<div className="min-h-0 flex-1 overflow-y-auto p-3">
				{selectedToolCall ? (
					<ToolCallDetail
						paired={selectedToolCall}
						onBack={() => selectNode(selectedNode.id)}
						onSelectLlm={() => selectNode(selectedNode.id, selectedToolCall.llmStep.entryId)}
					/>
				) : selectedStep?.kind === "llm_call" ? (
					<LlmCallDetail
						key={selectedStep.entryId}
						sessionId={session.sessionId}
						step={selectedStep}
						calls={selectedLlmCalls}
						onBack={() => selectNode(selectedNode.id)}
						onSelectToolCall={(paired) => selectNode(selectedNode.id, selectedStep.entryId, paired.call.id)}
					/>
				) : selectedStep ? (
					<div className="space-y-3 text-xs">
						<div className="flex items-center justify-between gap-2">
							<Button
								variant="ghost"
								size="xs"
								className="h-6 gap-1 px-1.5 text-muted-foreground"
								onClick={() => selectNode(selectedNode.id)}
							>
								<ArrowLeft className="size-3" />
								<span>{t("tree.inspector.backToTurn")}</span>
							</Button>
							{selectedStep.timestamp > 0 && (
								<span className="text-[11px] text-muted-foreground tabular-nums">
									{relativeTime(selectedStep.timestamp)}
								</span>
							)}
						</div>
						<div className="rounded-lg border bg-muted/20 p-2.5 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed">
							{selectedStep.fullText ?? selectedStep.preview}
						</div>
					</div>
				) : (
					<div className="space-y-3">
						<UsageSummaryGrid
							usage={selectedNode.totalUsage}
							contextTokens={contextTokens}
							contextDelta={contextDelta}
							llmCallCount={selectedNode.llmCallCount}
							toolCallCount={selectedNode.toolCallCount}
						/>
						<TurnTimeline
							items={turnTimeline}
							onSelectStep={(stepId) => selectNode(selectedNode.id, stepId)}
							onSelectToolCall={(paired) => selectNode(selectedNode.id, paired.llmStep.entryId, paired.call.id)}
						/>
					</div>
				)}
			</div>
		</div>
	);
}
