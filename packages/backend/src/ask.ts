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
					"Ask the user one or more questions and wait for their answers. Supports single choice, multiple choice and free text. The user can always write their own answer or cancel.",
				promptSnippet: "Ask the user for decisions or missing information",
				promptGuidelines: [
					"Use ask when user input is needed before proceeding. Group related questions. Provide concise, mutually exclusive choices and mark the recommended option with recommended: true when there is a clear default. Do not interpret cancellation as approval or repeatedly ask the same cancelled question.",
				],
				executionMode: "sequential",
				parameters: Type.Object(
					{
						prompts: Type.Array(
							Type.Object(
								{
									title: Type.String({ minLength: 1, maxLength: 1000 }),
									body: Type.Optional(Type.String({ maxLength: 10000 })),
									placeholder: Type.Optional(Type.String({ maxLength: 500 })),
									multiple: Type.Optional(Type.Boolean()),
									choices: Type.Optional(
										Type.Array(
											Type.Object(
												{
													label: Type.String({ minLength: 1, maxLength: 1000 }),
													description: Type.Optional(Type.String({ maxLength: 4000 })),
													recommended: Type.Optional(Type.Boolean()),
												},
												{ additionalProperties: false },
											),
											{ maxItems: 20 },
										),
									),
								},
								{ additionalProperties: false },
							),
							{ minItems: 1, maxItems: 20 },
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
