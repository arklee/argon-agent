import type { LiveStatus, OpenChoices, Row, Segment, Turn } from "./types";

/** Flattens transcript segments into the rows shown by the virtual list. */
export function transcriptRows(
	segments: readonly Segment[],
	choices: OpenChoices,
	live?: { status: LiveStatus; startedAt?: number },
): Row[] {
	const rows: Row[] = [];
	const turns = segments.filter((segment) => segment.type === "turn");
	let turnIndex = 0;
	for (const segment of segments) {
		if (segment.type === "item") {
			if (segment.item.kind === "user") rows.push({ kind: "user", key: `item-${segment.item.id}`, item: segment.item });
			else rows.push({ kind: "notice", key: `item-${segment.item.id}`, item: segment.item });
			continue;
		}
		const turn = segment.turn;
		const fold = foldable(turn);
		const open = choices.turns.get(turn.id) ?? false;
		if (fold) rows.push({ kind: "turnHeader", key: `turn-${turn.id}`, turn, open });
		for (const entry of turn.entries) {
			if (fold && !open && (entry.type === "group" || (entry.type === "reply" && !entry.final))) continue;
			if (entry.type === "group")
				rows.push({
					kind: "group",
					key: `group-${entry.group.key}`,
					turn,
					group: entry.group,
					open: choices.groups.get(entry.group.key) ?? entry.group.live,
				});
			else if (entry.type === "reply") rows.push({ kind: "reply", key: `reply-${entry.key}`, turn, reply: entry });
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
