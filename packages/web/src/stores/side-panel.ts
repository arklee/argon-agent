import type { FileDiff } from "@argon/shared";
import { create } from "zustand";

/**
 * The right side panel (decisions D26). Whether it is open, the active tab and its width are global and
 * per browser, kept in localStorage like the sidebar; what each tab shows is keyed by the active session's cwd.
 */
/** Built-in tab ids; extensions add their own through the sidePanel.tab slot (decisions D28). */
export type SidePanelTabId = "files" | "git" | "terminal" | "subagents" | "tree" | (string & {});

/** A file shown in the files tab (decisions D22). `target` is passed to fs.readFile as is. */
export interface OpenFile {
	/** Identifies the tab: the same target opened again reuses it. */
	key: string;
	target: string;
	/** The directory `target` resolves against; may differ from the cwd the panel is keyed by. */
	cwd?: string;
	/** Changes to this file known where it was opened from (a tool call or the turn's change list). */
	diffs?: FileDiff[];
	/** Bumped on every open, so opening the same file again scrolls back to its line. */
	nonce: number;
}

/** What the panel shows for one cwd. */
export interface CwdPanelState {
	/** Open files, in tab order. */
	files: OpenFile[];
	/** Key of the file shown; undefined shows the file tree. */
	active?: string;
	/** Expanded directories of the file tree (backend paths). */
	expanded: string[];
	/** Repository roots whose section is collapsed in the Git tab. */
	gitCollapsed: string[];
	/** The terminal shown in the terminal tab. */
	terminal?: string;
}

const emptyCwd: CwdPanelState = { files: [], expanded: [], gitCollapsed: [] };

export const SIDE_PANEL_MIN_WIDTH = 320;
/** Room the chat keeps beside the panel. */
export const SIDE_PANEL_CHAT_MIN_WIDTH = 360;

export const SUBAGENT_DETAIL_DEFAULT_HEIGHT = 360;
export const SUBAGENT_DETAIL_MIN_HEIGHT = 180;
export const SUBAGENT_LIST_MIN_HEIGHT = 40;
export const SUBAGENT_LIST_COLLAPSE_ENTER = 96;
export const SUBAGENT_LIST_COLLAPSE_EXIT = 132;

const storageKey = "argon.sidePanel";
/** Width saved by the file panel before D26. */
const legacyWidthKey = "argon.filePanelWidth";

interface Stored {
	open: boolean;
	tab: SidePanelTabId;
	/** Set by dragging the panel's edge; unset is the CSS default. */
	width?: number;
	/** Height of the bottom subagent transcript pane when split in the Subagents tab. */
	subagentDetailHeight?: number;
	/** Whether lines wrap in the file viewer (defaults to true). */
	wordWrap?: boolean;
}

function read(): Stored {
	try {
		const stored = JSON.parse(localStorage.getItem(storageKey) ?? "{}") as Partial<Stored>;
		const width = typeof stored.width === "number" ? stored.width : Number(localStorage.getItem(legacyWidthKey));
		const subagentDetailHeight =
			typeof stored.subagentDetailHeight === "number" && Number.isFinite(stored.subagentDetailHeight)
				? Math.max(SUBAGENT_DETAIL_MIN_HEIGHT, stored.subagentDetailHeight)
				: undefined;
		return {
			open: stored.open === true,
			// An unknown or unavailable tab falls back to the first shown one when rendered.
			tab: typeof stored.tab === "string" && stored.tab ? stored.tab : "files",
			width: width >= SIDE_PANEL_MIN_WIDTH ? width : undefined,
			subagentDetailHeight,
			wordWrap: stored.wordWrap !== false,
		};
	} catch {
		return { open: false, tab: "files", wordWrap: true };
	}
}

function write(state: Stored): void {
	try {
		localStorage.setItem(
			storageKey,
			JSON.stringify({
				open: state.open,
				tab: state.tab,
				width: state.width,
				subagentDetailHeight: state.subagentDetailHeight,
				wordWrap: state.wordWrap,
			}),
		);
		localStorage.removeItem(legacyWidthKey);
	} catch {
		// Kept for this page only.
	}
}

interface SidePanelState extends Stored {
	byCwd: Record<string, CwdPanelState>;
	treeExpandedSessionId?: string;
	subagentDetailByParent: Record<string, string | undefined>;
	setTreeExpanded(sessionId?: string): void;
	setSubagentDetail(parentSessionId: string, childSessionId: string | undefined): void;
	setSubagentDetailHeight(height: number | undefined): void;
	inspectSubagentInPanel(parentSessionId: string, childSessionId: string): void;
	setOpen(open: boolean): void;
	toggle(): void;
	/** Open the panel on `tab`. */
	show(tab: SidePanelTabId): void;
	setWidth(width: number | undefined): void;
	setWordWrap(wordWrap: boolean): void;
	toggleWordWrap(): void;
	/** Show a file in the files tab for `cwd` (the session's cwd), opening the panel. */
	openFile(cwd: string, file: Omit<OpenFile, "nonce" | "key">): void;
	closeFile(cwd: string, key: string): void;
	/** Show an open file, or the file tree (undefined). */
	setActiveFile(cwd: string, key: string | undefined): void;
	setExpanded(cwd: string, path: string, expanded: boolean): void;
	collapseAll(cwd: string): void;
	setGitCollapsed(cwd: string, repoRoot: string, collapsed: boolean): void;
	setActiveTerminal(cwd: string, terminalId: string): void;
}

export function cwdPanel(state: { byCwd: Record<string, CwdPanelState> }, cwd: string): CwdPanelState {
	return state.byCwd[cwd] ?? emptyCwd;
}

let nonce = 0;

export const useSidePanel = create<SidePanelState>((set, get) => {
	const update = (patch: Partial<Stored>) => {
		set(patch);
		write(get());
	};
	const patchCwd = (cwd: string, patch: (current: CwdPanelState) => Partial<CwdPanelState>) =>
		set((s) => {
			const current = cwdPanel(s, cwd);
			return { byCwd: { ...s.byCwd, [cwd]: { ...current, ...patch(current) } } };
		});
	return {
		...read(),
		byCwd: {},
		treeExpandedSessionId: undefined,
		subagentDetailByParent: {},
		setTreeExpanded: (treeExpandedSessionId) => set({ treeExpandedSessionId }),
		setSubagentDetail: (parentSessionId, childSessionId) =>
			set((s) => ({
				subagentDetailByParent: { ...s.subagentDetailByParent, [parentSessionId]: childSessionId },
			})),
		setSubagentDetailHeight: (subagentDetailHeight) => update({ subagentDetailHeight }),
		inspectSubagentInPanel: (parentSessionId, childSessionId) => {
			set((s) => ({
				subagentDetailByParent: { ...s.subagentDetailByParent, [parentSessionId]: childSessionId },
			}));
			update({ open: true, tab: "subagents" });
		},
		setOpen: (open) => update({ open }),
		toggle: () => update({ open: !get().open }),
		show: (tab) => update({ open: true, tab }),
		setWidth: (width) => update({ width }),
		setWordWrap: (wordWrap) => update({ wordWrap }),
		toggleWordWrap: () => update({ wordWrap: !(get().wordWrap ?? true) }),
		openFile(cwd, file) {
			const key = `${file.cwd ?? ""}\0${file.target}`;
			const opened: OpenFile = { ...file, key, nonce: ++nonce };
			patchCwd(cwd, (current) => {
				const index = current.files.findIndex((x) => x.key === key);
				const files = index < 0 ? [...current.files, opened] : current.files.map((x, i) => (i === index ? opened : x));
				return { files, active: key };
			});
			update({ open: true, tab: "files" });
		},
		closeFile(cwd, key) {
			patchCwd(cwd, (current) => {
				const index = current.files.findIndex((x) => x.key === key);
				if (index < 0) return {};
				const files = current.files.filter((x) => x.key !== key);
				const active = current.active === key ? (files[index] ?? files[index - 1])?.key : current.active;
				return { files, active };
			});
		},
		setActiveFile(cwd, key) {
			patchCwd(cwd, () => ({ active: key }));
		},
		setExpanded(cwd, path, expanded) {
			patchCwd(cwd, (current) => ({
				expanded: expanded
					? [...current.expanded.filter((x) => x !== path), path]
					: current.expanded.filter((x) => x !== path),
			}));
		},
		collapseAll(cwd) {
			patchCwd(cwd, () => ({ expanded: [] }));
		},
		setActiveTerminal(cwd, terminalId) {
			patchCwd(cwd, () => ({ terminal: terminalId }));
		},
		setGitCollapsed(cwd, repoRoot, collapsed) {
			patchCwd(cwd, (current) => ({
				gitCollapsed: collapsed
					? [...current.gitCollapsed.filter((x) => x !== repoRoot), repoRoot]
					: current.gitCollapsed.filter((x) => x !== repoRoot),
			}));
		},
	};
});
