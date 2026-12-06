import type { AskAnswer, AskPrompt } from "@argon/shared";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { InteractionBroker } from "./interactions.ts";

/** Native GUI tool: no TUI runtime, external service, or model call is involved. */
export function createAskExtension(broker: () => InteractionBroker): InlineExtension {
	return {
		name: "ask",
		builtin: true,
		replaceable: true,
		factory(pi) {
			pi.registerTool({
				name: "ask",
				label: "Ask",
				description:
					"Ask the user 1-3 focused questions and wait for their answers when blocked by genuine ambiguity, meaningful tradeoffs, or missing external information. Supports single choice, multiple choice, and free-form text; the UI automatically adds an 'Other' option for choice questions and a cancel action.",
				promptSnippet: "Ask the user for decisions or missing external information",
				promptGuidelines: [
					"When to ask: only call ask when blocked by genuine product/architecture ambiguity, multiple valid approaches with meaningful tradeoffs, or missing external information (credentials, environment details, user preference) that cannot be discovered from the codebase or read-only tools.",
					"When NOT to ask: do not ask questions you can answer by reading files or running read-only checks. Do not ask trivial 'should I proceed?' confirmations or use ask as a substitute for tool approval. If an obvious safe default exists, proceed with it and mention it instead of blocking.",
					"Question design: group 1-3 related questions into one call. Keep title to a short single sentence. Put longer context, commands, or code snippets in body (Markdown supported, including fenced code blocks so the user can copy them) — never stuff long commands or multi-line text into choice labels.",
					"Choices vs. free text: provide 2-4 concise, mutually exclusive choices for discrete decisions; put the recommended option first with recommended: true, keep label short (1-5 words), and explain impact or tradeoffs in description (one short sentence). Never include an 'Other' or 'Custom' choice — the UI adds a free-form 'Other' input automatically. Omit choices (and set a helpful placeholder) when asking for open-ended input such as names, paths, or custom rules.",
					"Do not interpret cancellation as approval or repeatedly ask the same cancelled question.",
				],
				executionMode: "sequential",
				parameters: Type.Object(
					{
						prompts: Type.Array(
							Type.Object(
								{
									title: Type.String({
										minLength: 1,
										maxLength: 1000,
										description: "Short, single-sentence question shown to the user.",
									}),
									body: Type.Optional(
										Type.String({
											maxLength: 10000,
											description:
												"Optional Markdown context, commands, or code snippets (use fenced code blocks for copyable commands).",
										}),
									),
									placeholder: Type.Optional(
										Type.String({
											maxLength: 500,
											description: "Hint shown in the free-text input or the 'Other' input.",
										}),
									),
									multiple: Type.Optional(
										Type.Boolean({
											description: "Allow selecting multiple choices (default false).",
										}),
									),
									choices: Type.Optional(
										Type.Array(
											Type.Object(
												{
													label: Type.String({
														minLength: 1,
														maxLength: 1000,
														description: "Concise user-facing option label (1-5 words). Do not include commands here.",
													}),
													description: Type.Optional(
														Type.String({
															maxLength: 4000,
															description: "One short sentence explaining impact or tradeoff if selected.",
														}),
													),
													recommended: Type.Optional(
														Type.Boolean({
															description: "Mark true for the recommended default option and place it first.",
														}),
													),
												},
												{ additionalProperties: false },
											),
											{
												maxItems: 20,
												description:
													"2-4 mutually exclusive choices for discrete decisions. Omit for open-ended free-text questions. Never include an 'Other' option.",
											},
										),
									),
								},
								{ additionalProperties: false },
							),
							{
								minItems: 1,
								maxItems: 20,
								description: "1-3 focused questions to ask the user.",
							},
						),
					},
					{ additionalProperties: false },
				),
				async execute(
					toolCallId,
					params,
					signal,
				): Promise<{
					content: { type: "text"; text: string }[];
					details: { prompts: AskPrompt[]; cancelled?: boolean; answers?: AskAnswer[] };
				}> {
					const prompts: AskPrompt[] = params.prompts.map((p, i) => ({
						id: `q${i + 1}`,
						title: p.title.trim(),
						body: p.body,
						...(p.placeholder ? { placeholder: p.placeholder } : {}),
						multiple: p.multiple ?? false,
						choices: (p.choices ?? []).map((c, j) => ({
							id: `c${j + 1}`,
							label: c.label.trim(),
							description: c.description,
							...(c.recommended ? { recommended: true } : {}),
						})),
					}));
					if (prompts.some((p) => !p.title || p.choices.some((c) => !c.label)))
						throw new Error("Questions and choices must not be blank");
					const response = await broker().request(
						{ kind: "ask", toolCallId, prompts },
						{ signal, fallback: { cancelled: true } },
					);
					if (!("answers" in response))
						return {
							content: [{ type: "text", text: "Question cancelled. No answer or approval was provided." }],
							details: { cancelled: true, prompts },
						};
					const text = prompts
						.map((p) => {
							const a = response.answers.find((a) => a.id === p.id)!;
							const selected = a.selections.map((id) => p.choices.find((c) => c.id === id)!.label);
							return `${p.title}\n${[
								...(selected.length ? [`Selected options: ${selected.join(", ")}`] : []),
								...(a.customAnswer ? [`${p.choices.length ? "Other answer" : "Answer"}: ${a.customAnswer}`] : []),
								...(a.notes ? [`Additional notes: ${a.notes}`] : []),
								...(a.text ? [`User text: ${a.text}`] : []),
							].join("\n")}`;
						})
						.join("\n\n");
					return { content: [{ type: "text", text }], details: { prompts, answers: response.answers } };
				},
			});
		},
	};
}
