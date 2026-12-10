import type { TrajectoryItemDetail, TrajectorySnapshot } from "@argon/shared";
import { create } from "zustand";
import { entryRows, mergeTail, type TrajectorySource } from "@/lib/trajectory";
import { useApp } from "@/stores/app";
import { useSidePanel } from "@/stores/side-panel";

/** Trajectory view state (decisions D54, docs/trajectory.md): shared by the main-area and side-panel layouts. */

export interface TrajectoryDisplay {
	thinking: boolean;
	results: boolean;
	system: boolean;
}

export interface TrajectorySelection {
	sessionId: string;
	source: TrajectorySource;
	rowId: string;
}

const storageKey = "argon.trajectory";

function readDisplay(): TrajectoryDisplay {
	try {
		const raw = JSON.parse(localStorage.getItem(storageKey) ?? "{}") as Partial<{ display: TrajectoryDisplay }>;
		return {
			thinking: raw.display?.thinking !== false,
			results: raw.display?.results !== false,
			system: raw.display?.system === true,
		};
	} catch {
		return { thinking: true, results: true, system: false };
	}
}

function writeDisplay(display: TrajectoryDisplay): void {
	try {
		localStorage.setItem(storageKey, JSON.stringify({ display }));
	} catch {
		// Kept for this page only.
	}
}

const branchKey = (sessionId: string, source: TrajectorySource) => `${sessionId}|${source}`;
const detailKey = (sessionId: string, entryId: string, leafId?: string) =>
	`${sessionId}|${entryId}${leafId ? `|${leafId}` : ""}`;
let nonce = 0;

interface TrajectoryState {
	snapshots: Record<string, TrajectorySnapshot>;
	/** Side branches opened under fork rows, by `${sessionId}|${source}`. */
	branches: Record<string, TrajectorySnapshot>;
	loading: Record<string, boolean>;
	details: Record<string, TrajectoryItemDetail | null>;
	selection?: TrajectorySelection;
	/** Explicit open / closed turns per session; turns without an entry use the default (only the last is open). */
	turnOpen: Record<string, Record<string, boolean>>;
	/** Open fork rows and side-branch turns, by `${sessionId}|${id}`. */
	open: Record<string, true>;
	/** Side panel layout: the selected row is shown as a page instead of the list. */
	compactDetail: boolean;
	inspectorTabs: Record<string, string>;
	display: TrajectoryDisplay;
	scrollChatRequest?: { sessionId: string; entryIds: string[]; nonce: number };
	scrollRowRequest?: { sessionId: string; rowId: string; nonce: number };
	/** Turn in view in the chat (side panel layout marks it). */
	chatTurn?: { sessionId: string; turnId: string };

	load(sessionId: string, opts?: { tail?: boolean }): Promise<void>;
	loadBranch(sessionId: string, source: TrajectorySource, leafId: string, afterEntryId: string): Promise<void>;
	/** `leafId`: the side branch the element was shown on (tool results can differ per branch). */
	loadDetail(sessionId: string, entryId: string, leafId?: string): Promise<TrajectoryItemDetail | null>;
	select(selection: TrajectorySelection | undefined, opts?: { openDetail?: boolean }): void;
	setCompactDetail(open: boolean): void;
	setTurnOpen(sessionId: string, turnId: string, open: boolean): void;
	setAllTurns(sessionId: string, open: boolean): void;
	toggleOpen(sessionId: string, id: string): void;
	setInspectorTab(kind: string, tab: string): void;
	setDisplay(patch: Partial<TrajectoryDisplay>): void;
	requestScrollChat(sessionId: string, entryIds: string[]): void;
	setChatEntry(sessionId: string, entryId: string): void;
	/** From the chat: show this entry's row in the side panel. */
	locate(sessionId: string, entryId: string): Promise<void>;
	invalidateDetails(sessionId: string): void;
}

export const useTrajectory = create<TrajectoryState>((set, get) => ({
	snapshots: {},
	branches: {},
	loading: {},
	details: {},
	selection: undefined,
	turnOpen: {},
	open: {},
	compactDetail: false,
	inspectorTabs: {},
	display: readDisplay(),

	async load(sessionId, opts) {
		const previous = get().snapshots[sessionId];
		const tail = Boolean(opts?.tail && previous);
		if (!previous) set((s) => ({ loading: { ...s.loading, [sessionId]: true } }));
		const getTrajectory = useApp.getState().getTrajectory;
		let next = await getTrajectory(sessionId, tail ? { tailItems: 2 } : {});
		if (next && tail && previous) {
			const merged = mergeTail(previous, next);
			next = merged ?? (await getTrajectory(sessionId));
		}
		set((s) => ({
			loading: { ...s.loading, [sessionId]: false },
			...(next ? { snapshots: { ...s.snapshots, [sessionId]: next } } : {}),
		}));
	},

	async loadBranch(sessionId, source, leafId, afterEntryId) {
		const key = branchKey(sessionId, source);
		set((s) => ({ loading: { ...s.loading, [key]: true } }));
		const next = await useApp.getState().getTrajectory(sessionId, { leafId, afterEntryId });
		set((s) => ({
			loading: { ...s.loading, [key]: false },
			...(next ? { branches: { ...s.branches, [key]: next } } : {}),
		}));
	},

	async loadDetail(sessionId, entryId, leafId) {
		const key = detailKey(sessionId, entryId, leafId);
		if (key in get().details) return get().details[key] ?? null;
		const item = await useApp.getState().getTrajectoryItem(sessionId, entryId, leafId);
		set((s) => ({ details: { ...s.details, [key]: item } }));
		return item;
	},

	select(selection, opts) {
		set({ selection, ...(opts?.openDetail !== undefined ? { compactDetail: opts.openDetail } : {}) });
	},

	setCompactDetail(compactDetail) {
		set({ compactDetail });
		if (!compactDetail) {
			const sel = get().selection;
			if (sel) {
				nonce += 1;
				set({ scrollRowRequest: { sessionId: sel.sessionId, rowId: `${sel.source}|${sel.rowId}`, nonce } });
			}
		}
	},

	setTurnOpen(sessionId, turnId, open) {
		set((s) => ({ turnOpen: { ...s.turnOpen, [sessionId]: { ...s.turnOpen[sessionId], [turnId]: open } } }));
	},

	setAllTurns(sessionId, open) {
		const snapshot = get().snapshots[sessionId];
		if (!snapshot) return;
		const next: Record<string, boolean> = {};
		for (const item of snapshot.items) if (item.type === "turn") next[item.id] = open;
		set((s) => ({ turnOpen: { ...s.turnOpen, [sessionId]: next } }));
	},

	toggleOpen(sessionId, id) {
		set((s) => {
			const key = `${sessionId}|${id}`;
			const open = { ...s.open };
			if (open[key]) delete open[key];
			else open[key] = true;
			return { open };
		});
	},

	setInspectorTab(kind, tab) {
		set((s) => ({ inspectorTabs: { ...s.inspectorTabs, [kind]: tab } }));
	},

	setDisplay(patch) {
		const display = { ...get().display, ...patch };
		set({ display });
		writeDisplay(display);
	},

	requestScrollChat(sessionId, entryIds) {
		nonce += 1;
		set({ scrollChatRequest: { sessionId, entryIds, nonce } });
	},

	setChatEntry(sessionId, entryId) {
		const snapshot = get().snapshots[sessionId];
		if (!snapshot) return;
		const turnId = entryRows(snapshot.items).get(entryId)?.turnId;
		const current = get().chatTurn;
		if (!turnId || (current?.sessionId === sessionId && current.turnId === turnId)) return;
		set({ chatTurn: { sessionId, turnId } });
	},

	async locate(sessionId, entryId) {
		const panel = useSidePanel.getState();
		if (panel.treeExpandedSessionId !== sessionId) panel.show("tree");
		if (!get().snapshots[sessionId]) await get().load(sessionId);
		const snapshot = get().snapshots[sessionId];
		const row = snapshot && entryRows(snapshot.items).get(entryId);
		if (!row) return;
		if (row.turnId) get().setTurnOpen(sessionId, row.turnId, true);
		set({ selection: { sessionId, source: "main", rowId: row.rowId }, compactDetail: false });
		nonce += 1;
		set({ scrollRowRequest: { sessionId, rowId: `main|${row.rowId}`, nonce } });
	},

	invalidateDetails(sessionId) {
		set((s) => {
			const details: Record<string, TrajectoryItemDetail | null> = {};
			for (const [key, value] of Object.entries(s.details)) if (!key.startsWith(`${sessionId}|`)) details[key] = value;
			const branches: Record<string, TrajectorySnapshot> = {};
			for (const [key, value] of Object.entries(s.branches))
				if (!key.startsWith(`${sessionId}|`)) branches[key] = value;
			return { details, branches };
		});
	},
}));

export function trajectoryBranchKey(sessionId: string, source: TrajectorySource): string {
	return branchKey(sessionId, source);
}

export function trajectoryDetailKey(sessionId: string, entryId: string, leafId?: string): string {
	return detailKey(sessionId, entryId, leafId);
}
