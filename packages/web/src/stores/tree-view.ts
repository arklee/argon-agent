import type { SessionTreeNode, SessionTreeSnapshot } from "@argon/shared";
import { create } from "zustand";
import { useApp } from "@/stores/app";
import { useSidePanel } from "@/stores/side-panel";

export type TreeInspectorDock = "bottom" | "right";
export type TreeInspectorTab = "overview" | "steps" | "context" | "raw";

export const TREE_INSPECTOR_DEFAULT_WIDTH = 360;
export const TREE_INSPECTOR_MIN_WIDTH = 260;
export const TREE_RAIL_MIN_WIDTH = 52;
export const TREE_RAIL_ENTER_WIDTH = 110;
export const TREE_RAIL_EXIT_WIDTH = 140;

export const TREE_INSPECTOR_DEFAULT_HEIGHT = 320;
export const TREE_INSPECTOR_MIN_HEIGHT = 180;
export const TREE_RAIL_MIN_HEIGHT = 52;
export const TREE_RAIL_ENTER_HEIGHT = 80;
export const TREE_RAIL_EXIT_HEIGHT = 110;

const storageKey = "argon.treeView";

interface Stored {
	inspectorDock: TreeInspectorDock;
	inspectorWidth?: number;
	inspectorHeight?: number;
	syncWithChat: boolean;
}

function read(): Stored {
	try {
		const raw = JSON.parse(localStorage.getItem(storageKey) ?? "{}") as Partial<Stored>;
		const dock: TreeInspectorDock =
			raw.inspectorDock === "bottom" || raw.inspectorDock === "right" ? raw.inspectorDock : "right";
		const width =
			typeof raw.inspectorWidth === "number" && Number.isFinite(raw.inspectorWidth)
				? Math.max(TREE_INSPECTOR_MIN_WIDTH, raw.inspectorWidth)
				: undefined;
		const height =
			typeof raw.inspectorHeight === "number" && Number.isFinite(raw.inspectorHeight)
				? Math.max(TREE_INSPECTOR_MIN_HEIGHT, raw.inspectorHeight)
				: undefined;
		const syncWithChat = raw.syncWithChat === true;
		return { inspectorDock: dock, inspectorWidth: width, inspectorHeight: height, syncWithChat };
	} catch {
		return { inspectorDock: "right", syncWithChat: false };
	}
}

function write(state: Stored): void {
	try {
		localStorage.setItem(
			storageKey,
			JSON.stringify({
				inspectorDock: state.inspectorDock,
				inspectorWidth: state.inspectorWidth,
				inspectorHeight: state.inspectorHeight,
				syncWithChat: state.syncWithChat,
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
	loading: boolean;
	selectedNodeId?: string;
	selectedStepId?: string;
	/** A tool call inside the selected node; shows the call and its result together. */
	selectedToolCallId?: string;
	expandedNodeIds: Record<string, true>;
	inspectorTab: TreeInspectorTab;
	focusRequest?: { sessionId: string; nodeId: string; nonce: number };
	scrollChatRequest?: { sessionId: string; entryIds: string[]; nonce: number };
	/** Node matching the chat scroll position. Highlight only: unlike selection it never opens the inspector. */
	scrollHighlight?: { sessionId: string; nodeId: string };

	ensureSession(sessionId: string): void;
	loadTree(sessionId: string): Promise<SessionTreeSnapshot | undefined>;
	selectNode(nodeId?: string, stepId?: string, toolCallId?: string): void;
	toggleNodeExpanded(nodeId: string): void;
	setInspectorTab(tab: TreeInspectorTab): void;
	setInspectorDock(dock: TreeInspectorDock): void;
	setInspectorWidth(width?: number): void;
	setInspectorHeight(height?: number): void;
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
		loading: false,
		selectedNodeId: undefined,
		selectedStepId: undefined,
		selectedToolCallId: undefined,
		expandedNodeIds: {},
		inspectorTab: "overview",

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
			const snapshot = await useApp.getState().getSessionTree(sessionId);
			if (snapshot) {
				set((s) => ({
					snapshots: { ...s.snapshots, [sessionId]: snapshot },
					loading: false,
				}));
			} else {
				set({ loading: false });
			}
			return snapshot;
		},

		selectNode(selectedNodeId, selectedStepId, selectedToolCallId) {
			// Picking a step or tool call (e.g. on the canvas) shows it, unless a tab that follows the step is open.
			const showSteps = Boolean(selectedStepId || selectedToolCallId) && get().inspectorTab === "overview";
			set({ selectedNodeId, selectedStepId, selectedToolCallId, ...(showSteps ? { inspectorTab: "steps" } : {}) });
		},

		toggleNodeExpanded(nodeId) {
			set((s) => {
				const next = { ...s.expandedNodeIds };
				if (next[nodeId]) delete next[nodeId];
				else next[nodeId] = true;
				return { expandedNodeIds: next };
			});
		},

		setInspectorTab(inspectorTab) {
			set({ inspectorTab });
		},

		setInspectorDock(inspectorDock) {
			updateStored({ inspectorDock });
		},

		setInspectorWidth(inspectorWidth) {
			updateStored({ inspectorWidth });
		},

		setInspectorHeight(inspectorHeight) {
			updateStored({ inspectorHeight });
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
