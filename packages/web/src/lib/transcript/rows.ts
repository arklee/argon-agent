import type { TurnFoldMode } from "./fold-mode";
import type { LiveStatus, OpenChoices, Row, Segment, Turn } from "./types";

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
		for (const entry of turn.entries) {
			// What the turn's fold hides stays in the list, marked, so folding animates instead of cutting rows.
			const foldable = fold && (entry.type === "group" || (entry.type === "reply" && !entry.final));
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

/** Whether a completed turn has process content or commentary that can be folded. */
export function foldable(turn: Turn): boolean {
	return (
		turn.status === "done" &&
		turn.entries.some((entry) => entry.type === "group" || (entry.type === "reply" && !entry.final))
	);
}
