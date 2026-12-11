import type { ContextBreakdownSnapshot, SessionTreeNode, SessionTreeSnapshot } from "@argon/shared";
import { create } from "zustand";
import { useApp } from "@/stores/app";
import { useSidePanel } from "@/stores/side-panel";

export type InspectorViewMode = "trajectory" | "outline";

const storageKey = "argon.treeView";

interface Stored {
	syncWithChat: boolean;
	summaryCollapsed: boolean;
	viewMode: InspectorViewMode;
	expandCalls: boolean;
}

function read(): Stored {
	try {
		const raw = JSON.parse(localStorage.getItem(storageKey) ?? "{}") as Partial<Stored>;
		return {
			syncWithChat: raw.syncWithChat === true,
			summaryCollapsed: raw.summaryCollapsed === true,
			viewMode: raw.viewMode === "outline" ? "outline" : "trajectory",
			expandCalls: raw.expandCalls === true,
		};
	} catch {
		return {
			syncWithChat: false,
			summaryCollapsed: false,
			viewMode: "trajectory",
			expandCalls: false,
		};
	}
}

function write(state: Stored): void {
	try {
		localStorage.setItem(
			storageKey,
			JSON.stringify({
				syncWithChat: state.syncWithChat,
				summaryCollapsed: state.summaryCollapsed,
				viewMode: state.viewMode,
				expandCalls: state.expandCalls,
			}),
		);
	} catch {
		// Kept for this page only.
	}
}

export function findTreeNodeForEntry(
	snapshot: SessionTreeSnapshot | undefined,
	entryId: string,
): SessionTreeNode | undefined {
	if (!snapshot) return undefined;
	return snapshot.nodes.find(
		(n) =>
			n.entryIds.includes(entryId) ||
			n.headEntryId === entryId ||
			n.tailEntryId === entryId ||
			n.userEntryId === entryId,
	);
}

let requestNonce = 0;

interface TreeViewState extends Stored {
	sessionId?: string;
	snapshots: Record<string, SessionTreeSnapshot>;
	breakdowns: Record<string, ContextBreakdownSnapshot>;
	loading: boolean;
	selectedNodeId?: string;
	selectedStepId?: string;
	/** A tool call inside the selected node; shows the call and its result together. */
	selectedToolCallId?: string;
	expandedNodeIds: Record<string, true>;
	focusRequest?: { sessionId: string; nodeId: string; nonce: number };
	scrollChatRequest?: { sessionId: string; entryIds: string[]; nonce: number };
	/** Node matching the chat scroll position. Highlight only: unlike selection it never opens the inspector. */
	scrollHighlight?: { sessionId: string; nodeId: string };

	ensureSession(sessionId: string): void;
	loadTree(sessionId: string): Promise<SessionTreeSnapshot | undefined>;
	loadContextBreakdown(sessionId: string): Promise<ContextBreakdownSnapshot | undefined>;
	selectNode(nodeId?: string, stepId?: string, toolCallId?: string): void;
	clearSelection(): void;
	toggleNodeExpanded(nodeId: string): void;
	toggleSummaryCollapsed(): void;
	setViewMode(mode: InspectorViewMode): void;
	toggleExpandCalls(): void;
	setSyncWithChat(sync: boolean): void;
	toggleSyncWithChat(): void;
	requestFocusNode(sessionId: string, nodeId: string): void;
	setScrollHighlight(sessionId: string, nodeId: string | undefined): void;
	requestScrollChat(sessionId: string, entryIds: string[]): void;
	locateEntry(sessionId: string, entryId: string): Promise<void>;
}

export const useTreeView = create<TreeViewState>((set, get) => {
	const updateStored = (patch: Partial<Stored>) => {
		set(patch);
		write(get());
	};

	return {
		...read(),
		sessionId: undefined,
		snapshots: {},
		breakdowns: {},
		loading: false,
		selectedNodeId: undefined,
		selectedStepId: undefined,
		selectedToolCallId: undefined,
		expandedNodeIds: {},

		ensureSession(sessionId) {
			if (get().sessionId === sessionId) return;
			set({
				sessionId,
				selectedNodeId: undefined,
				selectedStepId: undefined,
				selectedToolCallId: undefined,
				expandedNodeIds: {},
			});
		},

		async loadTree(sessionId) {
			get().ensureSession(sessionId);
			const hadSnapshot = Boolean(get().snapshots[sessionId]);
			if (!hadSnapshot) set({ loading: true });
			const [snapshot, breakdown] = await Promise.all([
				useApp.getState().getSessionTree(sessionId),
				useApp.getState().getContextBreakdown(sessionId),
			]);
			set((s) => ({
				...(snapshot ? { snapshots: { ...s.snapshots, [sessionId]: snapshot } } : {}),
				...(breakdown ? { breakdowns: { ...s.breakdowns, [sessionId]: breakdown } } : {}),
				loading: false,
			}));
			return snapshot;
		},

		async loadContextBreakdown(sessionId) {
			const breakdown = await useApp.getState().getContextBreakdown(sessionId);
			if (breakdown) {
				set((s) => ({ breakdowns: { ...s.breakdowns, [sessionId]: breakdown } }));
			}
			return breakdown;
		},

		selectNode(selectedNodeId, selectedStepId, selectedToolCallId) {
			set({ selectedNodeId, selectedStepId, selectedToolCallId });
		},

		clearSelection() {
			set({ selectedNodeId: undefined, selectedStepId: undefined, selectedToolCallId: undefined });
		},

		toggleNodeExpanded(nodeId) {
			set((s) => {
				const next = { ...s.expandedNodeIds };
				if (next[nodeId]) delete next[nodeId];
				else next[nodeId] = true;
				return { expandedNodeIds: next };
			});
		},

		toggleSummaryCollapsed() {
			updateStored({ summaryCollapsed: !get().summaryCollapsed });
		},

		setViewMode(viewMode) {
			updateStored({ viewMode });
		},

		toggleExpandCalls() {
			updateStored({ expandCalls: !get().expandCalls });
		},

		setSyncWithChat(syncWithChat) {
			updateStored({ syncWithChat });
		},

		toggleSyncWithChat() {
			const syncWithChat = !get().syncWithChat;
			updateStored({ syncWithChat });
			if (!syncWithChat) set({ scrollHighlight: undefined });
		},

		setScrollHighlight(sessionId, nodeId) {
			set({ scrollHighlight: nodeId ? { sessionId, nodeId } : undefined });
		},

		requestFocusNode(sessionId, nodeId) {
			requestNonce += 1;
			set({ focusRequest: { sessionId, nodeId, nonce: requestNonce } });
		},

		requestScrollChat(sessionId, entryIds) {
			requestNonce += 1;
			set({ scrollChatRequest: { sessionId, entryIds, nonce: requestNonce } });
		},

		async locateEntry(sessionId, entryId) {
			useSidePanel.getState().show("tree");
			let snapshot = get().snapshots[sessionId];
			let node = findTreeNodeForEntry(snapshot, entryId);
			if (!node) {
				snapshot = await get().loadTree(sessionId);
				node = findTreeNodeForEntry(snapshot, entryId);
			}
			if (!node) return;
			get().selectNode(node.id);
			get().requestFocusNode(sessionId, node.id);
		},
	};
});
