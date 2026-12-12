import type { FileDiff } from "@argon/shared";
import { create } from "zustand";
import {
	currentPage,
	type MainHistory,
	type MainPage,
	popPage,
	pushPage,
	withoutSession,
} from "@/gui/runtime/navigation";
import { useSlots } from "@/slots/registry";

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
	/** `target` is an exact absolute path (from the file tree): fs.readFile parses no anchors or quotes. */
	literal?: boolean;
	/**
	 * The absolute backend path `target` resolved to, as fs.readFile last reported it (tabs are read
	 * when shown, and opening a file shows it). Matches the file tree's paths on rename / delete
	 * whatever form `target` has (relative, `~/…`, with a line anchor).
	 */
	resolved?: string;
	/** Changes to this file known where it was opened from (a tool call or the turn's change list). */
	diffs?: FileDiff[];
	/** Tab to show when opened: "changes" (needs `diffs`) or the file itself (default). */
	view?: "file" | "changes";
	/** Keep Markdown source/preview choice when the workspace moves between panes. */
	preview?: boolean;
	/** Explicit review navigation targets a mapped comment instead of the original link's line. */
	commentId?: string;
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
	/** File whose git commit history is shown in the Git tab. */
	fileHistory?: { path: string; repoRoot?: string; repoPath?: string; nonce: number };
}

const emptyCwd: CwdPanelState = { files: [], expanded: [], gitCollapsed: [] };

export const SIDE_PANEL_MIN_WIDTH = 320;
/** Room the chat keeps beside the panel. */
export const SIDE_PANEL_CHAT_MIN_WIDTH = 360;

/** Read the mounted panel's context at action time, including after an async operation. */
interface PanelHost {
	activeSession(): { sessionId: string; cwd: string } | undefined;
	coversMain(): boolean;
}

const storageKey = "argon.sidePanel";
/** Width saved by the file panel before D26. */
const legacyWidthKey = "argon.filePanelWidth";

interface Stored {
	open: boolean;
	tab: SidePanelTabId;
	/** Set by dragging the panel's edge; unset is the CSS default. */
	width?: number;
	/** Whether lines wrap in the file viewer (defaults to true). */
	wordWrap?: boolean;
}

function read(): Stored {
	try {
		const stored = JSON.parse(localStorage.getItem(storageKey) ?? "{}") as Partial<Stored>;
		const width = typeof stored.width === "number" ? stored.width : Number(localStorage.getItem(legacyWidthKey));
		return {
			open: stored.open === true,
			// An unknown or unavailable tab falls back to the first shown one when rendered.
			tab: typeof stored.tab === "string" && stored.tab ? stored.tab : "files",
			width: width >= SIDE_PANEL_MIN_WIDTH ? width : undefined,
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
				wordWrap: state.wordWrap,
			}),
		);
		localStorage.removeItem(legacyWidthKey);
	} catch {
		// Kept for this page only.
	}
}

interface SidePanelState extends Stored {
	bindHost(host: PanelHost): () => void;
	byCwd: Record<string, CwdPanelState>;
	mainViews: MainHistory;
	subagentDetailByParent: Record<string, string | undefined>;
	expandTab(sessionId: string, tab: string): void;
	leaveMain(page: MainPage, restore?: boolean): boolean;
	returnToChat(sessionId: string, cwd: string): void;
	forgetViews(sessionId?: string): void;
	setSubagentDetail(parentSessionId: string, childSessionId: string | undefined): void;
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
	/** Record the absolute path a tab's target resolved to (see OpenFile.resolved). */
	setResolved(cwd: string, key: string, resolved: string): void;
	setFileView(cwd: string, key: string, patch: Pick<OpenFile, "view" | "preview">): void;
	/** Show an open file, or the file tree (undefined). */
	setActiveFile(cwd: string, key: string | undefined): void;
	/** Move an open file tab to another tab's position. */
	reorderFile(cwd: string, fromKey: string, toKey: string): void;
	setExpanded(cwd: string, path: string, expanded: boolean): void;
	collapseAll(cwd: string): void;
	setGitCollapsed(cwd: string, repoRoot: string, collapsed: boolean): void;
	setActiveTerminal(cwd: string, terminalId: string): void;
	openFileHistory(cwd: string, path: string, options?: { repoRoot?: string; repoPath?: string }): void;
	clearFileHistory(cwd: string): void;
	/** A file or directory was renamed / moved from the file tree: follow it in open tabs and expanded dirs. */
	pathMoved(cwd: string, from: string, to: string): void;
	/** A file or directory was deleted from the file tree: close its tabs and forget it. */
	pathRemoved(cwd: string, path: string): void;
}

/** `path` itself or something inside it, when `path` is an absolute backend path (either separator). */
function under(candidate: string, path: string): boolean {
	return candidate === path || candidate.startsWith(`${path}/`) || candidate.startsWith(`${path}\\`);
}

function fileKey(file: Pick<OpenFile, "cwd" | "target" | "literal">): string {
	// Reuse plain paths across tree and chat, but never conflate an exact name with a possible
	// display anchor, percent escape or trimmed path. Only the backend resolves the target.
	const distinct = file.literal && /:\d+$|#L\d|%[\da-f]{2}|\s$/i.test(file.target);
	return `${distinct ? "literal" : "link"}\0${file.cwd ?? ""}\0${file.target}`;
}

export function cwdPanel(state: { byCwd: Record<string, CwdPanelState> }, cwd: string): CwdPanelState {
	return state.byCwd[cwd] ?? emptyCwd;
}

export function editorInMain(state: SidePanelState, cwd: string, sessionId: string | undefined) {
	return currentPage(state.mainViews, sessionId, cwd)?.tab === "files";
}

let nonce = 0;

export const useSidePanel = create<SidePanelState>((set, get) => {
	let host: PanelHost | undefined;
	const update = (patch: Partial<Stored>) => {
		set(patch);
		write(get());
	};
	const patchCwd = (cwd: string, patch: (current: CwdPanelState) => Partial<CwdPanelState>) =>
		set((s) => {
			const current = cwdPanel(s, cwd);
			const next = { ...current, ...patch(current) };
			// Closing or deleting the last file also removes the editor underneath any session pages.
			const editor = current.files.length && !next.files.length ? currentPage(s.mainViews, undefined, cwd) : undefined;
			return {
				byCwd: { ...s.byCwd, [cwd]: next },
				mainViews: editor?.tab === "files" ? popPage(s.mainViews, editor) : s.mainViews,
			};
		});
	return {
		...read(),
		bindHost(next) {
			host = next;
			return () => {
				if (host === next) host = undefined;
			};
		},
		byCwd: {},
		mainViews: [],
		subagentDetailByParent: {},
		expandTab(sessionId, tab) {
			const session = host?.activeSession();
			if (!host || session?.sessionId !== sessionId) return;
			const main = useSlots.getState().entries["sidePanel.tab"].find((entry) => entry.id === tab)?.main;
			if (!main || (tab === "files" && !cwdPanel(get(), session.cwd).files.length)) return;
			const overlay = get().open && host.coversMain();
			set((s) => ({
				mainViews:
					main.scope === "workspace"
						? pushPage(withoutSession(s.mainViews, sessionId), { cwd: session.cwd, tab, overlay })
						: pushPage(s.mainViews, { sessionId, tab, overlay }),
				...(overlay ? { open: false } : {}),
			}));
		},
		leaveMain(page, restore = false) {
			const session = host?.activeSession();
			if (!session || currentPage(get().mainViews, session.sessionId, session.cwd) !== page) return false;
			const mainViews = popPage(get().mainViews, page);
			// Workspace Back goes to chat even on narrow screens; only Dock reopens its panel.
			const show = restore || (page.sessionId !== undefined && page.overlay && !get().open);
			set({ mainViews, ...(show ? { open: true, tab: page.tab } : {}) });
			if (show) write(get());
			return true;
		},
		returnToChat(sessionId, cwd) {
			const session = host?.activeSession();
			if (!host || session?.sessionId !== sessionId || session.cwd !== cwd) return;
			const open = get().open && !host.coversMain();
			set((s) => ({
				mainViews: withoutSession(s.mainViews, sessionId, cwd),
				open,
			}));
		},
		forgetViews(sessionId) {
			if (!sessionId) set({ mainViews: [] });
			else if (currentPage(get().mainViews, sessionId))
				set((s) => ({ mainViews: withoutSession(s.mainViews, sessionId) }));
		},
		setSubagentDetail: (parentSessionId, childSessionId) =>
			set((s) => ({
				subagentDetailByParent: { ...s.subagentDetailByParent, [parentSessionId]: childSessionId },
			})),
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
			const key = fileKey(file);
			patchCwd(cwd, (current) => {
				const index = current.files.findIndex((x) => x.key === key);
				const previous = current.files[index];
				const opened: OpenFile = {
					resolved: previous?.resolved,
					// Explicit navigation reapplies the backend line target; plain tab switches preserve preview.
					preview: previous?.preview === false ? false : undefined,
					...file,
					key,
					nonce: ++nonce,
				};
				const files = index < 0 ? [...current.files, opened] : current.files.map((x, i) => (i === index ? opened : x));
				return { files, active: key };
			});
			if (!editorInMain(get(), cwd, host?.activeSession()?.sessionId)) update({ open: true, tab: "files" });
		},
		setResolved(cwd, key, resolved) {
			patchCwd(cwd, (current) =>
				current.files.some((x) => x.key === key && x.resolved !== resolved)
					? { files: current.files.map((x) => (x.key === key ? { ...x, resolved } : x)) }
					: {},
			);
		},
		setFileView(cwd, key, patch) {
			patchCwd(cwd, (current) => ({
				files: current.files.map((file) => (file.key === key ? { ...file, ...patch } : file)),
			}));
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
		reorderFile(cwd, fromKey, toKey) {
			patchCwd(cwd, (current) => {
				const from = current.files.findIndex((x) => x.key === fromKey);
				const to = current.files.findIndex((x) => x.key === toKey);
				if (from < 0 || to < 0 || from === to) return {};
				const files = [...current.files];
				const [moved] = files.splice(from, 1);
				if (!moved) return {};
				files.splice(to, 0, moved);
				return { files };
			});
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
		openFileHistory(cwd, path, options) {
			patchCwd(cwd, () => ({
				fileHistory: { path, repoRoot: options?.repoRoot, repoPath: options?.repoPath, nonce: ++nonce },
			}));
			update({ open: true, tab: "git" });
		},
		clearFileHistory(cwd) {
			patchCwd(cwd, () => ({ fileHistory: undefined }));
		},
		pathMoved(cwd, from, to) {
			const move = (p: string) => (under(p, from) ? to + p.slice(from.length) : p);
			patchCwd(cwd, (current) => {
				let active = current.active;
				const files = new Map<string, OpenFile>();
				for (const file of current.files) {
					const path = file.resolved ?? file.target;
					let next = file;
					if (under(path, from)) {
						const moved = { ...file, target: move(path), resolved: move(path), literal: true };
						next = { ...moved, key: fileKey(moved) };
					}
					// Different line anchors collapse to the same exact path. Keep the active view.
					if (current.active === file.key) active = next.key;
					if (!files.has(next.key) || current.active === file.key) files.set(next.key, next);
				}
				return {
					files: [...files.values()],
					active,
					expanded: current.expanded.map(move),
					fileHistory: current.fileHistory && {
						...current.fileHistory,
						path: move(current.fileHistory.path),
						repoPath: under(current.fileHistory.path, from) ? undefined : current.fileHistory.repoPath,
					},
				};
			});
		},
		pathRemoved(cwd, path) {
			patchCwd(cwd, (current) => {
				const files = current.files.filter((file) => !under(file.resolved ?? file.target, path));
				const active = files.some((file) => file.key === current.active) ? current.active : undefined;
				return {
					files,
					active,
					expanded: current.expanded.filter((p) => !under(p, path)),
					fileHistory: current.fileHistory && under(current.fileHistory.path, path) ? undefined : current.fileHistory,
				};
			});
		},
	};
});

// Removing or replacing a registration invalidates its history, even if it later returns with the same id.
useSlots.subscribe((state, prev) => {
	const tabs = state.entries["sidePanel.tab"];
	const old = prev.entries["sidePanel.tab"];
	const history = useSidePanel.getState().mainViews;
	if (tabs === old || !history.length) return;
	const removed = old.filter((tab) => tab.main && !tabs.includes(tab));
	if (removed.length)
		useSidePanel.setState({ mainViews: history.filter((page) => !removed.some((tab) => tab.id === page.tab)) });
});
