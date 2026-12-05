import type { ToolPresetInfo } from "@argon/shared";
import { Copy, MoreHorizontal, Pencil, Plus, Star, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	draftFields,
	draftFromProfile,
	modeLabel,
	profileDescription,
	templateLabel,
} from "@/components/profiles/meta";
import { ProfileEditor } from "@/components/profiles/ProfileEditor";
import { ProfileWizard } from "@/components/profiles/ProfileWizard";
import { Group, Loading, Row } from "@/components/settings/parts";
import { presetDescription, presetLabel } from "@/components/ToolPresetPicker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Switch } from "@/components/ui/switch";
import { useApp } from "@/stores/app";
import { useSettings } from "@/stores/settings";

/** Settings → Profiles (D35 §4): user profiles, the new-profile wizard and the deep editor. */
export function PresetsSection() {
	const { t } = useTranslation();
	const argon = useSettings((s) => s.settings?.argon);
	const updateArgon = useSettings((s) => s.updateArgon);
	const presets = useApp((s) => s.toolPresets);
	const modes = useApp((s) => s.agentModes);
	const templates = useApp((s) => s.profileTemplates);
	const refreshToolPresets = useApp((s) => s.refreshToolPresets);
	const savePreset = useApp((s) => s.savePreset);
	const deletePreset = useApp((s) => s.deletePreset);
	const createFromTemplate = useApp((s) => s.createProfileFromTemplate);

	const [wizardOpen, setWizardOpen] = useState(false);
	const [editing, setEditing] = useState<ToolPresetInfo | undefined>();

	useEffect(() => {
		void refreshToolPresets();
	}, [refreshToolPresets]);

	if (!argon) return <Loading />;

	const enabled = argon.presetsEnabled !== false;
	const defaultId = argon.defaultToolPreset;
	const profiles = presets.filter((p) => !p.builtin);
	// Legacy built-in presets stay resolvable; list one only while it is still the default (D35 item 1).
	const legacy = presets.filter((p) => p.builtin && p.id === defaultId);
	const supportsTemplates = templates.length > 0;

	const duplicate = async (source: ToolPresetInfo) => {
		const draft = draftFromProfile(source, modes);
		const name = t("profiles.copyName", { name: source.label });
		if (source.templateId && templates.some((tpl) => tpl.id === source.templateId)) {
			const { name: _ignored, ...overrides } = draftFields(
				draft,
				modes.find((m) => m.id === draft.mode),
			);
			await createFromTemplate({ templateId: source.templateId, name, overrides });
			return;
		}
		const ids = new Set(presets.map((p) => p.id));
		let id = `${source.id}-copy`;
		for (let n = 2; ids.has(id); n++) id = `${source.id}-copy-${n}`;
		await savePreset({
			id,
			...draftFields(
				{ ...draft, name },
				modes.find((m) => m.id === draft.mode),
			),
		});
	};

	return (
		<>
			<Group title={t("profiles.list.title")}>
				<div className="flex items-center justify-between gap-4 py-2">
					<p className="text-xs text-muted-foreground">{t("profiles.list.description")}</p>
					<Button size="sm" disabled={!enabled || !supportsTemplates} onClick={() => setWizardOpen(true)}>
						<Plus className="mr-1 size-3.5" />
						{t("profiles.list.new")}
					</Button>
				</div>
				{!supportsTemplates && <p className="pb-2 text-xs text-muted-foreground">{t("profiles.list.oldBackend")}</p>}
				{profiles.length === 0 && legacy.length === 0 ? (
					<div className="rounded-lg border border-dashed px-4 py-8 text-center">
						<p className="text-sm">{t("profiles.list.empty")}</p>
						<p className="mt-1 text-xs text-muted-foreground">{t("profiles.list.emptyHint")}</p>
					</div>
				) : (
					<div className="divide-y">
						{[...profiles, ...legacy].map((profile) => {
							const template = templates.find((tpl) => tpl.id === profile.templateId);
							const mode = modes.find((m) => m.id === profile.mode);
							const updated =
								template && profile.templateVersion !== undefined && template.version > profile.templateVersion;
							const isDefault = profile.id === defaultId;
							return (
								<div key={profile.id} className="flex items-center justify-between gap-4 py-3">
									<button
										type="button"
										disabled={profile.builtin}
										onClick={() => setEditing(profile)}
										className="min-w-0 flex-1 text-left disabled:cursor-default"
									>
										<div className="flex flex-wrap items-center gap-1.5">
											<span className="truncate text-sm font-medium">
												{profile.builtin ? presetLabel(profile.id, presets, t) : profile.label}
											</span>
											{isDefault && <Badge className="text-[10px]">{t("profiles.default")}</Badge>}
											{template && (
												<Badge variant="secondary" className="text-[10px]">
													{templateLabel(template, t)}
												</Badge>
											)}
											{!template && mode && (
												<Badge variant="secondary" className="text-[10px]">
													{modeLabel(mode, t)}
												</Badge>
											)}
											{profile.builtin && (
												<Badge variant="outline" className="text-[10px]">
													{t("profiles.legacy")}
												</Badge>
											)}
											{updated && (
												<Badge variant="outline" className="text-[10px]">
													{t("profiles.templateUpdated")}
												</Badge>
											)}
											{profile.unsandboxed && (
												<Badge
													variant="outline"
													className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:text-amber-300"
												>
													{t("presets.unsandboxed")}
												</Badge>
											)}
										</div>
										<p className="mt-0.5 truncate text-xs text-muted-foreground">
											{profile.builtin
												? presetDescription(profile, t)
												: profileDescription(profile, templates, modes, t)}
											{profile.match?.providers?.length
												? ` · ${t("profiles.list.matches", { providers: profile.match.providers.join(", ") })}`
												: ""}
										</p>
									</button>
									<div className="flex shrink-0 items-center gap-1">
										{!profile.builtin && (
											<Button
												variant="ghost"
												size="icon-xs"
												title={t("profiles.list.edit")}
												aria-label={t("profiles.list.edit")}
												onClick={() => setEditing(profile)}
											>
												<Pencil />
											</Button>
										)}
										<DropdownMenu>
											<DropdownMenuTrigger asChild>
												<Button variant="ghost" size="icon-xs" aria-label={t("profiles.list.more")}>
													<MoreHorizontal />
												</Button>
											</DropdownMenuTrigger>
											<DropdownMenuContent align="end">
												{!isDefault && (
													<DropdownMenuItem onSelect={() => void updateArgon({ defaultToolPreset: profile.id })}>
														<Star />
														{t("profiles.list.setDefault")}
													</DropdownMenuItem>
												)}
												<DropdownMenuItem onSelect={() => void duplicate(profile)}>
													<Copy />
													{t("profiles.list.duplicate")}
												</DropdownMenuItem>
												{!profile.builtin && (
													<>
														<DropdownMenuSeparator />
														<DropdownMenuItem variant="destructive" onSelect={() => void deletePreset(profile.id)}>
															<Trash2 />
															{t("profiles.list.delete")}
														</DropdownMenuItem>
													</>
												)}
											</DropdownMenuContent>
										</DropdownMenu>
									</div>
								</div>
							);
						})}
					</div>
				)}
			</Group>

			<Group title={t("settings.presets.system")}>
				<Row label={t("settings.presets.enable")} description={t("settings.presets.enableDescription")}>
					<Switch checked={enabled} onCheckedChange={(checked) => void updateArgon({ presetsEnabled: checked })} />
				</Row>
			</Group>

			{wizardOpen && (
				<ProfileWizard
					open
					onOpenChange={setWizardOpen}
					onCreated={(profile) => {
						setWizardOpen(false);
						setEditing(profile);
					}}
				/>
			)}
			{editing && <ProfileEditor profile={editing} onOpenChange={(open) => !open && setEditing(undefined)} />}
		</>
	);
}
