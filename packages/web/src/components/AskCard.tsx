import type { Interaction, InteractionResponse } from "@argon/shared";
import { MessageCircleQuestion } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { ASK_TEXT_LIMIT, type AskDraft, prepareAskAnswer } from "@/lib/ask-answer";

export function AskCard({
	interaction,
	onRespond,
}: {
	interaction: Extract<Interaction, { kind: "ask" }>;
	onRespond: (response: InteractionResponse) => void;
}) {
	const { t } = useTranslation();
	const [answers, setAnswers] = useState<AskDraft[]>(() =>
		interaction.prompts.map((p) => ({
			id: p.id,
			selections: [],
			customAnswer: "",
			notes: "",
			other: false,
			notesOpen: false,
		})),
	);
	const [page, setPage] = useState(0);
	const prompt = interaction.prompts[page]!;
	const answer = answers[page]!;
	const inputId = `${interaction.id}-${prompt.id}`;
	const lastPage = page === answers.length - 1;
	const prepared = answers.map((draft, i) => prepareAskAnswer(interaction.prompts[i]!, draft));
	const canSubmit = prepared.every((a) => a.complete && !a.tooLong);
	const submit = () => {
		if (canSubmit) onRespond({ answers: prepared.map((a) => a.answer) });
	};
	const update = (id: string, patch: Partial<(typeof answers)[number]>) =>
		setAnswers((items) => items.map((a) => (a.id === id ? { ...a, ...patch } : a)));
	return (
		<section className="rounded-xl border bg-card p-3 shadow-sm" aria-label={t("ask.title")}>
			<div className="mb-3 flex items-center gap-2 text-sm font-medium">
				<MessageCircleQuestion className="size-4 shrink-0" />
				<span className="flex-1">{t("ask.title")}</span>
				<span className="text-xs text-muted-foreground" aria-live="polite">
					{t("ask.page", { current: String(page + 1), total: String(answers.length) })}
				</span>
			</div>
			<div key={prompt.id} className="max-h-[45vh] overflow-y-auto overscroll-contain pr-1">
				<fieldset key={prompt.id} className="min-w-0 space-y-2">
					<legend className="mb-1 whitespace-pre-wrap break-words text-sm font-medium">{prompt.title}</legend>
					{prompt.body && (
						<p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{prompt.body}</p>
					)}
					{prompt.choices.length > 0 && (
						<p className="text-xs text-muted-foreground">{t(prompt.multiple ? "ask.multiple" : "ask.single")}</p>
					)}
					{prompt.choices.map((choice) => (
						<label
							key={choice.id}
							className="flex cursor-pointer items-start gap-2 rounded-lg border p-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-accent"
						>
							<input
								type={prompt.multiple ? "checkbox" : "radio"}
								name={inputId}
								value={choice.id}
								className="mt-1 accent-primary"
								checked={answer.selections.includes(choice.id)}
								onChange={(event) =>
									update(prompt.id, {
										other: prompt.multiple ? answer.other : false,
										selections: prompt.multiple
											? event.target.checked
												? [...answer.selections, choice.id]
												: answer.selections.filter((id) => id !== choice.id)
											: [choice.id],
									})
								}
							/>
							<span className="min-w-0 whitespace-pre-wrap break-words">
								{choice.label}
								{choice.description && (
									<span className="mt-0.5 block text-xs text-muted-foreground">{choice.description}</span>
								)}
							</span>
						</label>
					))}
					{prompt.choices.length > 0 && (
						<label className="flex cursor-pointer items-center gap-2 rounded-lg border p-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-accent">
							<input
								type={prompt.multiple ? "checkbox" : "radio"}
								name={inputId}
								checked={answer.other}
								onChange={(event) =>
									update(prompt.id, {
										other: event.target.checked,
										selections: prompt.multiple ? answer.selections : [],
									})
								}
							/>
							{t("ask.other")}
						</label>
					)}
					{(prompt.choices.length === 0 || answer.other) && (
						<>
							<label htmlFor={`${inputId}-answer`} className="block text-xs text-muted-foreground">
								{t("ask.text")}
							</label>
							<Textarea
								id={`${inputId}-answer`}
								value={answer.customAnswer ?? ""}
								maxLength={ASK_TEXT_LIMIT}
								onChange={(event) => update(prompt.id, { customAnswer: event.target.value })}
								className="min-h-16 text-sm"
							/>
						</>
					)}
					{prompt.choices.length > 0 && (
						<details
							open={answer.notesOpen}
							onToggle={(event) => update(prompt.id, { notesOpen: event.currentTarget.open })}
						>
							<summary className="cursor-pointer text-xs text-muted-foreground">{t("ask.addNotes")}</summary>
							<label htmlFor={`${inputId}-notes`} className="sr-only">
								{t("ask.notes")}
							</label>
							<Textarea
								id={`${inputId}-notes`}
								value={answer.notes ?? ""}
								maxLength={ASK_TEXT_LIMIT}
								onChange={(event) => update(prompt.id, { notes: event.target.value })}
								className="mt-2 min-h-16 text-sm"
							/>
						</details>
					)}
					{prepared[page]!.tooLong && (
						<p role="alert" className="text-xs text-destructive">
							{t("ask.tooLong", { limit: String(ASK_TEXT_LIMIT) })}
						</p>
					)}
				</fieldset>
			</div>
			<div className="mt-3 flex flex-wrap items-center gap-2">
				<Button variant="ghost" size="sm" onClick={() => onRespond({ cancelled: true })}>
					{t("common.cancel")}
				</Button>
				<span className="flex-1" />
				{page > 0 && (
					<Button variant="outline" size="sm" onClick={() => setPage(page - 1)}>
						{t("ask.previous")}
					</Button>
				)}
				{lastPage ? (
					<Button size="sm" disabled={!canSubmit} onClick={submit}>
						{t("common.submit")}
					</Button>
				) : (
					<Button size="sm" onClick={() => setPage(page + 1)}>
						{t("ask.next")}
					</Button>
				)}
			</div>
		</section>
	);
}
