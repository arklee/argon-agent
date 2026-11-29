import type { AskAnswer, AskPrompt, InteractionResponse } from "@argon/shared";
import { RequestError } from "./request-error.ts";

/** Validate before resolving the broker so malformed answers leave the question pending. */
export function validateAskResponse(prompts: AskPrompt[], input: unknown): InteractionResponse {
	const invalid = (): never => {
		throw new RequestError(
			"bad_request",
			"Invalid ask answer. Answer every question, using its option IDs or non-empty text.",
		);
	};
	if (!input || typeof input !== "object") return invalid();
	if ("cancelled" in input && input.cancelled === true) return { cancelled: true };
	// Legacy clients edit a JSON answer template in the existing editor interaction.
	if ("value" in input && typeof input.value === "string") {
		try {
			input = JSON.parse(input.value);
		} catch {
			return invalid();
		}
	}
	if (
		!input ||
		typeof input !== "object" ||
		!("answers" in input) ||
		!Array.isArray(input.answers) ||
		input.answers.length !== prompts.length
	)
		return invalid();
	const seen = new Set<string>();
	const answers: AskAnswer[] = [];
	for (const raw of input.answers) {
		if (!raw || typeof raw !== "object" || typeof raw.id !== "string" || seen.has(raw.id)) return invalid();
		const prompt = prompts.find((p) => p.id === raw.id);
		if (
			!prompt ||
			!Array.isArray(raw.selections) ||
			raw.selections.some((id: unknown) => typeof id !== "string" || !prompt.choices.some((c) => c.id === id))
		)
			return invalid();
		if (new Set(raw.selections).size !== raw.selections.length || (!prompt.multiple && raw.selections.length > 1))
			return invalid();
		const structured = "customAnswer" in raw || "notes" in raw;
		if (!structured && raw.text !== undefined && (typeof raw.text !== "string" || raw.text.length > 20_000))
			return invalid();
		for (const field of [raw.customAnswer, raw.notes]) {
			if (field !== undefined && (typeof field !== "string" || field.length > 20_000)) return invalid();
		}
		const customAnswer = raw.customAnswer?.trim();
		const notes = raw.notes?.trim();
		const text = structured ? undefined : raw.text?.trim();
		if (!raw.selections.length && !customAnswer && !text) return invalid();
		if (!prompt.multiple && raw.selections.length && customAnswer) return invalid();
		seen.add(raw.id);
		answers.push({
			id: raw.id,
			selections: [...raw.selections],
			...(text ? { text } : {}),
			...(customAnswer ? { customAnswer } : {}),
			...(notes ? { notes } : {}),
		});
	}
	return { answers: prompts.map((p) => answers.find((a) => a.id === p.id)!) };
}
