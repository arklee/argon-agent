import type { ToolPresetInfo } from "@argon/shared";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	draftFields,
	draftFromDefaults,
	HEADLINE_FEATURES,
	type ProfileDraft,
	splitList,
	templateLabel,
} from "@/components/profiles/meta";
import { FeatureToggles, StepList, TemplateCards, WorkModeFields } from "@/components/profiles/parts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useApp } from "@/stores/app";

const STEPS = ["template", "workMode", "features", "finish"] as const;

/** New-profile wizard (D35): template → work mode → features → name & matching. Opens the editor afterwards. */
export function ProfileWizard({
	open,
	onOpenChange,
	onCreated,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onCreated: (profile: ToolPresetInfo) => void;
}) {
	const { t } = useTranslation();
	const templates = useApp((s) => s.profileTemplates);
	const modes = useApp((s) => s.agentModes);
	const tools = useApp((s) => s.availableTools);
	const features = useApp((s) => s.presetFeatures);
	const create = useApp((s) => s.createProfileFromTemplate);

	const [step, setStep] = useState(0);
	const [templateId, setTemplateId] = useState<string | undefined>(templates.find((tpl) => !tpl.advanced)?.id);
	const template = templates.find((tpl) => tpl.id === templateId);
	const [draft, setDraft] = useState<ProfileDraft | undefined>(() =>
		template ? draftFromDefaults(template.defaults, { name: templateLabel(template, t) }) : undefined,
	);
	const [setDefault, setSetDefault] = useState(false);
	const [busy, setBusy] = useState(false);
	const mode = useMemo(() => modes.find((m) => m.id === draft?.mode), [modes, draft?.mode]);

	const pick = (id: string) => {
		const tpl = templates.find((x) => x.id === id);
		if (!tpl) return;
		setTemplateId(id);
		setDraft(
			draftFromDefaults(tpl.defaults, {
				name: templateLabel(tpl, t),
				...(tpl.modeChoices?.[0] ? { mode: tpl.modeChoices[0] } : {}),
			}),
		);
	};
	const patch = (next: Partial<ProfileDraft>) => setDraft((d) => (d ? { ...d, ...next } : d));

	const finish = async () => {
		if (!template || !draft?.name.trim()) return;
		setBusy(true);
		try {
			const { name, ...overrides } = draftFields(draft, mode);
			const profile = await create({ templateId: template.id, name, overrides, setDefault });
			if (profile) onCreated(profile);
		} finally {
			setBusy(false);
		}
	};

	const stepLabels = STEPS.map((id) => ({ id, label: t(`profiles.wizard.steps.${id}`) }));
	const last = step === STEPS.length - 1;
	const stepId = STEPS[step] ?? "template";

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="flex h-[min(640px,85vh)] gap-0 overflow-hidden p-0 sm:max-w-3xl">
				<aside className="hidden w-52 shrink-0 flex-col border-r bg-muted/30 p-4 sm:flex">
					<DialogTitle className="mb-1 text-base">{t("profiles.wizard.title")}</DialogTitle>
					<DialogDescription className="mb-4 text-xs">{t("profiles.wizard.description")}</DialogDescription>
					<StepList steps={stepLabels} current={step} onSelect={setStep} />
				</aside>
				<div className="flex min-w-0 flex-1 flex-col">
					<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
						<h3 className="mb-1 text-base font-semibold">{t(`profiles.wizard.headings.${stepId}`)}</h3>
						<p className="mb-4 text-sm text-muted-foreground">{t(`profiles.wizard.hints.${stepId}`)}</p>
						{stepId === "template" && (
							<TemplateCards templates={templates} selected={templateId ? [templateId] : []} onToggle={pick} />
						)}
						{stepId === "workMode" && draft && (
							<WorkModeFields
								draft={draft}
								onChange={patch}
								modes={modes}
								allowedModes={template?.modeChoices}
								tools={tools}
							/>
						)}
						{stepId === "features" && draft && (
							<div className="space-y-4">
								<FeatureToggles
									draft={draft}
									onChange={patch}
									features={features}
									only={HEADLINE_FEATURES}
									ownsTools={mode?.ownsTools}
								/>
								<p className="text-xs text-muted-foreground">{t("profiles.wizard.moreLater")}</p>
							</div>
						)}
						{stepId === "finish" && draft && (
							<div className="space-y-4">
								<div className="space-y-1">
									<label htmlFor="pf-name" className="block text-xs font-medium">
										{t("profiles.fields.name")}
									</label>
									<Input id="pf-name" value={draft.name} onChange={(e) => patch({ name: e.target.value })} autoFocus />
								</div>
								<div className="space-y-1">
									<label htmlFor="pf-description" className="block text-xs font-medium">
										{t("profiles.fields.description")}
									</label>
									<Input
										id="pf-description"
										value={draft.description}
										onChange={(e) => patch({ description: e.target.value })}
										placeholder={t("settings.presets.descriptionPlaceholder")}
									/>
								</div>
								<div className="space-y-1">
									<span className="text-xs font-medium">{t("profiles.fields.matchProviders")}</span>
									<Input
										value={draft.providers.join(", ")}
										onChange={(e) => patch({ providers: splitList(e.target.value) })}
										placeholder="anthropic, openai"
										className="font-mono text-xs"
									/>
									<p className="text-[11px] text-muted-foreground">{t("settings.presets.matchDescription")}</p>
								</div>
								<div className="flex items-center justify-between gap-4 rounded-md border px-3 py-2.5">
									<span className="text-sm">{t("profiles.fields.setDefault")}</span>
									<Switch checked={setDefault} onCheckedChange={setSetDefault} />
								</div>
							</div>
						)}
					</div>
					<div className="flex items-center justify-between border-t px-6 py-3">
						<Button variant="ghost" size="sm" onClick={() => (step === 0 ? onOpenChange(false) : setStep(step - 1))}>
							{step === 0 ? t("common.cancel") : t("profiles.back")}
						</Button>
						<Button
							size="sm"
							disabled={!draft || busy || (last && !draft.name.trim())}
							onClick={() => (last ? void finish() : setStep(step + 1))}
						>
							{last ? t("profiles.wizard.create") : t("profiles.next")}
						</Button>
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
