import type { Interaction, ServerFrame, SessionEventEnvelope, SessionSnapshot, SessionState } from "@argon/shared";

/** Preserve IDs/seq and canonical state; only the wire presentation changes for older clients. */
export function legacyAskInteraction(interaction: Interaction): Interaction {
	if (interaction.kind !== "ask") return interaction;
	const { prompts, toolCallId: _toolCallId, ...base } = interaction;
	return {
		...base,
		kind: "editor",
		title: [
			"Answer the questions below by editing the JSON template. Put option IDs in selections, or write your answer in customAnswer. For single-choice questions use only one of these. Add optional context in notes. Submit all answers together, or Cancel.",
			...prompts.map(
				(p) =>
					`${p.id}: ${p.title}${p.body ? `\n${p.body}` : ""}\n${p.multiple ? "Choose one or more" : "Choose one"}, or write your own answer.\n${p.choices.map((c) => `${c.id}: ${c.label}${c.description ? ` — ${c.description}` : ""}`).join("\n")}`,
			),
		].join("\n\n"),
		prefill: JSON.stringify(
			{ answers: prompts.map((p) => ({ id: p.id, selections: [], customAnswer: "", notes: "" })) },
			null,
			2,
		),
	};
}

export function legacyAskFrame(frame: ServerFrame): ServerFrame {
	const state = (s: SessionState): SessionState => ({
		...s,
		pendingInteractions: s.pendingInteractions.map(legacyAskInteraction),
	});
	const envelope = (e: SessionEventEnvelope): SessionEventEnvelope => {
		if (e.event.type === "interaction_requested")
			return { ...e, event: { ...e.event, interaction: legacyAskInteraction(e.event.interaction) } };
		if (e.event.type === "reset") return { ...e, event: { ...e.event, state: state(e.event.state) } };
		return e;
	};
	const snapshot = (s: SessionSnapshot): SessionSnapshot => ({ ...s, state: state(s.state) });
	if (frame.kind === "session_event") return { ...frame, envelope: envelope(frame.envelope) };
	if (frame.kind !== "response" || !frame.ok || !frame.result || typeof frame.result !== "object") return frame;
	const result = frame.result;
	// sessions.create/open, sessions.attach (snapshot or replay). No traversal of user/tool content.
	if ("state" in result && "seq" in result) return { ...frame, result: snapshot(result as SessionSnapshot) };
	if ("snapshot" in result && result.snapshot)
		return { ...frame, result: { ...result, snapshot: snapshot(result.snapshot as SessionSnapshot) } };
	if ("events" in result && Array.isArray(result.events))
		return { ...frame, result: { ...result, events: result.events.map(envelope) } };
	return frame;
}
