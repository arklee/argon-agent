import type { TurnFoldMode } from "./fold-mode";
import type { LiveStatus, OpenChoices, Row, Segment, Turn, TurnEntry } from "./types";

/**
 * Flattens transcript segments into the rows shown by the virtual list. Nothing here opens or closes by
 * itself while the user reads: groups start closed whatever their state, and a finished turn folds by
 * default only as `foldMode` says (docs/transcript-redesign.md). The user's choices always win.
 */
export function transcriptRows(
	segments: readonly Segment[],
	choices: OpenChoices,
	live?: { status: LiveStatus; startedAt?: number },
	foldMode: TurnFoldMode = "nextMessage",
): Row[] {
	const rows: Row[] = [];
	const turns = segments.filter((segment) => segment.type === "turn");
	let turnIndex = 0;
	const lastUserIndex = segments.findLastIndex((segment) => segment.type === "item" && segment.item.kind === "user");
	for (const [segmentIndex, segment] of segments.entries()) {
		if (segment.type === "item") {
			if (segment.item.kind === "user") rows.push({ kind: "user", key: `item-${segment.item.id}`, item: segment.item });
			else rows.push({ kind: "notice", key: `item-${segment.item.id}`, item: segment.item });
			continue;
		}
		const turn = segment.turn;
		const fold = foldable(turn);
		const open = choices.turns.get(turn.id) ?? !foldedByDefault(foldMode, segmentIndex < lastUserIndex);
		if (fold) rows.push({ kind: "turnHeader", key: `turn-${turn.id}`, turn, open });
		for (const [entryIndex, entry] of turn.entries.entries()) {
			// What the turn's fold hides stays in the list, marked, so folding animates instead of cutting rows.
			// Only settled stretches fold: a stretch that runs, or ended badly, stays open (decisions D55).
			const foldable = fold && entryIndex < turn.settled && foldsAway(entry);
			const folded = foldable ? { folded: !open } : {};
			if (entry.type === "group")
				rows.push({
					kind: "group",
					key: `group-${entry.group.key}`,
					turn,
					group: entry.group,
					open: choices.groups.get(entry.group.key) ?? false,
					...folded,
				});
			else if (entry.type === "reply")
				rows.push({ kind: "reply", key: `reply-${entry.key}`, turn, reply: entry, ...folded });
			else if (entry.type === "notice")
				rows.push({ kind: "turnNotice", key: `turn-notice-${entry.item.id}`, turn, item: entry.item, ...folded });
			else rows.push({ kind: "pinned", key: `pinned-${entry.key}`, turn, call: entry.call });
		}
		if (turn.status !== "running")
			rows.push({ kind: "footer", key: `footer-${turn.id}`, turn, last: turnIndex === turns.length - 1 });
		turnIndex++;
	}
	if (live)
		rows.push({
			kind: "status",
			key: "status",
			status: live.status,
			...(live.startedAt === undefined ? {} : { startedAt: live.startedAt }),
		});
	return rows;
}

/** Whether a finished, foldable turn starts folded. `followed`: a user message comes after it. */
export function foldedByDefault(mode: TurnFoldMode, followed: boolean): boolean {
	return mode === "complete" || (mode === "nextMessage" && followed);
}

/** Resolves the single live status line from session state and send state. */
export function liveStatus(
	state: {
		status: string;
		compacting: boolean;
		retry?: { attempt: number; maxAttempts: number; errorMessage: string };
		workingMessage?: string;
	},
	sending: boolean,
): LiveStatus | undefined {
	if (state.retry) return { type: "retry", ...state.retry };
	if (state.compacting) return { type: "compacting" };
	if (state.status === "running" || sending) return { type: "working", message: state.workingMessage };
	return undefined;
}

/** Whether an entry goes under the turn's fold: process, notices and commentary; not answers or pinned calls. */
function foldsAway(entry: TurnEntry): boolean {
	return entry.type === "group" || entry.type === "notice" || (entry.type === "reply" && !entry.final);
}

/**
 * Whether a turn has a fold: its settled stretches (those that ended normally, decisions D55) have process,
 * notices or commentary. A running turn has one once an earlier stretch settled, so resuming never unfolds it.
 */
export function foldable(turn: Turn): boolean {
	return turn.entries.slice(0, turn.settled).some(foldsAway);
}
