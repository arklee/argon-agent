import type { FileDiff } from "@argon/shared";
import { create } from "zustand";

/**
 * The right side panel (decisions D26). Whether it is open, the active tab and its width are global and
 * per browser, kept in localStorage like the sidebar; what each tab shows is keyed by the active session's cwd.
 */
export type SidePanelTabId = "files";

/** A file shown in the files tab (decisions D22). `target` is passed to fs.readFile as is. */
export interface OpenFile {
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
	file?: OpenFile;
}

export const SIDE_PANEL_MIN_WIDTH = 320;
/** Room the chat keeps beside the panel. */
export const SIDE_PANEL_CHAT_MIN_WIDTH = 360;

const storageKey = "argon.sidePanel";
/** Width saved by the file panel before D26. */
const legacyWidthKey = "argon.filePanelWidth";

interface Stored {
	open: boolean;
	tab: SidePanelTabId;
	/** Set by dragging the panel's edge; unset is the CSS default. */
	width?: number;
}

const tabs: readonly SidePanelTabId[] = ["files"];

function read(): Stored {
	try {
		const stored = JSON.parse(localStorage.getItem(storageKey) ?? "{}") as Partial<Stored>;
		const width = typeof stored.width === "number" ? stored.width : Number(localStorage.getItem(legacyWidthKey));
		return {
			open: stored.open === true,
			tab: stored.tab && tabs.includes(stored.tab) ? stored.tab : "files",
			width: width >= SIDE_PANEL_MIN_WIDTH ? width : undefined,
		};
	} catch {
		return { open: false, tab: "files" };
	}
}

function write(state: Stored): void {
	try {
		localStorage.setItem(storageKey, JSON.stringify({ open: state.open, tab: state.tab, width: state.width }));
		localStorage.removeItem(legacyWidthKey);
	} catch {
		// Kept for this page only.
	}
}

interface SidePanelState extends Stored {
	byCwd: Record<string, CwdPanelState>;
	setOpen(open: boolean): void;
	toggle(): void;
	/** Open the panel on `tab`. */
	show(tab: SidePanelTabId): void;
	setWidth(width: number | undefined): void;
	/** Show a file in the files tab for `cwd` (the session's cwd), opening the panel. */
	openFile(cwd: string, file: Omit<OpenFile, "nonce">): void;
	closeFile(cwd: string): void;
}

let nonce = 0;

export const useSidePanel = create<SidePanelState>((set, get) => {
	const update = (patch: Partial<Stored>) => {
		set(patch);
		write(get());
	};
	return {
		...read(),
		byCwd: {},
		setOpen: (open) => update({ open }),
		toggle: () => update({ open: !get().open }),
		show: (tab) => update({ open: true, tab }),
		setWidth: (width) => update({ width }),
		openFile(cwd, file) {
			set((s) => ({ byCwd: { ...s.byCwd, [cwd]: { ...s.byCwd[cwd], file: { ...file, nonce: ++nonce } } } }));
			update({ open: true, tab: "files" });
		},
		closeFile(cwd) {
			set((s) => ({ byCwd: { ...s.byCwd, [cwd]: { ...s.byCwd[cwd], file: undefined } } }));
		},
	};
});
