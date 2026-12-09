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
					"Only call ask when blocked by genuine product/architecture ambiguity, approaches with meaningful tradeoffs, or missing external information (credentials, environment details, user preference) that files and read-only checks cannot reveal.",
					"Never ask what you can find out yourself, trivial 'should I proceed?' confirmations, or as a substitute for tool approval. If a safe default exists, proceed with it and mention it.",
					"Cancellation is not approval; do not ask a cancelled question again.",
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
											description:
												"Hint shown in the free-text input or the 'Other' input; set one when omitting choices.",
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
								description: "1-3 related questions, grouped into one call.",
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
