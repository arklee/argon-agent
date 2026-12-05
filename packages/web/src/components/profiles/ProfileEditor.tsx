import type { AvailableToolInfo, ToolPresetInfo } from "@argon/shared";
import { ChevronDown, ChevronRight, Lock, RotateCcw, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	draftFromDefaults,
	draftFromProfile,
	draftToPreset,
	featureLabel,
	type ProfileDraft,
	splitList,
	templateLabel,
} from "@/components/profiles/meta";
import { FeatureToggles, KeyFeatureSwitches, WorkModeFields } from "@/components/profiles/parts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";

const TABS = ["overview", "workMode", "features", "tools", "prompt"] as const;
export type Tab = (typeof TABS)[number];

const SHELL_TOOLS = new Set(["bash", "powershell"]);

/** Which draft fields each tab owns, for the "changed from template" dots and per-tab reset. */
const TAB_FIELDS: Record<Tab, (keyof ProfileDraft)[]> = {
	overview: ["providers", "models"],
	workMode: ["mode", "shellTool", "editTool"],
	features: ["features"],
	tools: ["include", "exclude"],
	prompt: ["slots", "force"],
};

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Deep profile editor (D35 §4): tabs, per-tool switches, diff-from-template markers. */
export function ProfileEditor({
	profile,
	onOpenChange,
}: {
	profile: ToolPresetInfo;
	onOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const templates = useApp((s) => s.profileTemplates);
	const modes = useApp((s) => s.agentModes);
	const tools = useApp((s) => s.availableTools);
	const features = useApp((s) => s.presetFeatures);
	const savePreset = useApp((s) => s.savePreset);

	const initial = useMemo(() => draftFromProfile(profile, modes), [profile, modes]);
	const [draft, setDraft] = useState<ProfileDraft>(initial);
	const [tab, setTab] = useState<Tab>("overview");
	const [saving, setSaving] = useState(false);
	const patch = (next: Partial<ProfileDraft>) => setDraft((d) => ({ ...d, ...next }));

	const template = templates.find((tpl) => tpl.id === profile.templateId);
	const baseline = useMemo(
		() => (template ? draftFromDefaults(template.defaults, { name: draft.name, id: draft.id }) : undefined),
		[template, draft.name, draft.id],
	);
	const mode = modes.find((m) => m.id === draft.mode);
	const workModeChanged = TAB_FIELDS.workMode.some((key) => !same(draft[key], initial[key]));
	const tabChanged = (key: Tab) =>
		baseline ? TAB_FIELDS[key].some((field) => !same(draft[field], baseline[field])) : false;
	const resetTab = (key: Tab) => {
		if (!baseline) return;
		const next: Partial<ProfileDraft> = {};
		for (const field of TAB_FIELDS[key]) Object.assign(next, { [field]: structuredClone(baseline[field]) });
		patch(next);
	};
	const dirty = !same(draft, initial);

	const save = async () => {
		if (!draft.name.trim()) return;
		setSaving(true);
		try {
			if (await savePreset(draftToPreset(draft, mode))) onOpenChange(false);
		} finally {
			setSaving(false);
		}
	};

	return (
		<Dialog open onOpenChange={onOpenChange}>
			<DialogContent className="flex h-[min(720px,88vh)] flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl">
				<header className="border-b px-6 pt-4">
					<div className="flex items-start justify-between gap-4">
						<div className="min-w-0">
							<DialogTitle className="truncate text-base">{draft.name || t("profiles.untitled")}</DialogTitle>
							<DialogDescription className="text-xs">
								{template
									? t("profiles.editor.basedOn", { template: templateLabel(template, t) })
									: t("profiles.editor.noTemplate")}
							</DialogDescription>
						</div>
						{template && profile.templateVersion !== undefined && template.version > profile.templateVersion && (
							<Badge variant="outline" className="shrink-0 text-[10px]">
								{t("profiles.templateUpdated")}
							</Badge>
						)}
					</div>
					<div className="mt-3 -mb-px flex gap-4 text-sm" role="tablist">
						{TABS.map((key) => (
							<button
								key={key}
								type="button"
								role="tab"
								aria-selected={tab === key}
								onClick={() => setTab(key)}
								className={cn(
									"relative border-b-2 pb-2 transition-colors",
									tab === key
										? "border-foreground font-medium text-foreground"
										: "border-transparent text-muted-foreground hover:text-foreground",
								)}
							>
								{t(`profiles.editor.tabs.${key}`)}
								{tabChanged(key) && (
									<span
										className="absolute -top-0.5 -right-2 size-1.5 rounded-full bg-primary"
										title={t("profiles.editor.changedFromTemplate")}
									/>
								)}
							</button>
						))}
					</div>
				</header>

				<div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
					{tabChanged(tab) && (
						<div className="mb-3 flex justify-end">
							<button
								type="button"
								onClick={() => resetTab(tab)}
								className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
							>
								<RotateCcw className="size-3" />
								{t("profiles.editor.resetTab")}
							</button>
						</div>
					)}
					{tab === "overview" && (
						<div className="space-y-4">
							<div className="space-y-1">
								<label htmlFor="pf-name" className="block text-xs font-medium">
									{t("profiles.fields.name")}
								</label>
								<Input id="pf-name" value={draft.name} onChange={(e) => patch({ name: e.target.value })} />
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
							<div className="space-y-2 border-t pt-4">
								<div className="text-xs font-medium">{t("settings.presets.matchSection")}</div>
								<p className="text-xs text-muted-foreground">{t("settings.presets.matchDescription")}</p>
								<div className="grid grid-cols-2 gap-3">
									<Input
										aria-label={t("settings.presets.matchProviders")}
										value={draft.providers.join(", ")}
										onChange={(e) => patch({ providers: splitList(e.target.value) })}
										placeholder={t("settings.presets.matchProviders")}
										className="font-mono text-xs"
									/>
									<Input
										aria-label={t("settings.presets.matchModels")}
										value={draft.models.join(", ")}
										onChange={(e) => patch({ models: splitList(e.target.value) })}
										placeholder={t("settings.presets.matchModels")}
										className="font-mono text-xs"
									/>
								</div>
							</div>
						</div>
					)}
					{tab === "workMode" && (
						<div className="space-y-3">
							{workModeChanged && (
								<div className="rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
									{t("profiles.editor.workModeWarning")}
								</div>
							)}
							<WorkModeFields draft={draft} onChange={patch} modes={modes} tools={tools} />
						</div>
					)}
					{tab === "features" && (
						<div className="space-y-4">
							<KeyFeatureSwitches draft={draft} onChange={patch} features={features} ownsTools={mode?.ownsTools} />
							<div className="border-t pt-3 text-xs font-medium text-muted-foreground">
								{t("profiles.keyFeatures.all")}
							</div>
							<FeatureToggles draft={draft} onChange={patch} features={features} ownsTools={mode?.ownsTools} />
						</div>
					)}
					{tab === "tools" && <ToolsTab draft={draft} onChange={patch} tools={tools} onGoTo={(key) => setTab(key)} />}
					{tab === "prompt" && <PromptTab draft={draft} onChange={patch} />}
				</div>

				<footer className="flex items-center justify-between gap-3 border-t px-6 py-3">
					<span className="text-xs text-muted-foreground">{dirty ? t("profiles.editor.unsaved") : ""}</span>
					<div className="flex gap-2">
						<Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
							{t("common.cancel")}
						</Button>
						<Button size="sm" disabled={saving || !dirty || !draft.name.trim()} onClick={() => void save()}>
							{t("common.save")}
						</Button>
					</div>
				</footer>
			</DialogContent>
		</Dialog>
	);
}

export function ToolsTab({
	draft,
	onChange,
	tools,
	onGoTo,
}: {
	draft: ProfileDraft;
	onChange: (patch: Partial<ProfileDraft>) => void;
	tools: readonly AvailableToolInfo[];
	onGoTo: (tab: Tab) => void;
}) {
	const { t } = useTranslation();
	const modes = useApp((s) => s.agentModes);
	const features = useApp((s) => s.presetFeatures);
	const [query, setQuery] = useState("");
	const [changedOnly, setChangedOnly] = useState(false);
	const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
	const mode = modes.find((m) => m.id === draft.mode);
	const required = new Set(mode?.requiredTools ?? []);

	if (mode?.ownsTools) return <p className="text-sm text-muted-foreground">{t("profiles.editor.toolsOwned")}</p>;

	const known = new Set(tools.map((tool) => tool.name));
	const unloaded = [...new Set([...draft.include, ...draft.exclude])]
		.filter((name) => !known.has(name))
		.map((name): AvailableToolInfo => ({ name, description: "", source: "__unloaded__" }));
	const all = [...tools, ...unloaded];

	const changed = (name: string) => draft.include.includes(name) || draft.exclude.includes(name);
	const enabled = (tool: AvailableToolInfo) =>
		draft.include.includes(tool.name) || (tool.defaultActive !== false && !draft.exclude.includes(tool.name));
	const toggle = (tool: AvailableToolInfo, on: boolean) => {
		const byDefault = tool.defaultActive !== false;
		const include = draft.include.filter((x) => x !== tool.name);
		const exclude = draft.exclude.filter((x) => x !== tool.name);
		if (on && !byDefault) include.push(tool.name);
		if (!on && byDefault) exclude.push(tool.name);
		onChange({ include, exclude });
	};

	const q = query.trim().toLowerCase();
	const visible = all.filter(
		(tool) =>
			(!q || tool.name.toLowerCase().includes(q) || tool.description.toLowerCase().includes(q)) &&
			(!changedOnly || changed(tool.name)),
	);
	const groups = new Map<string, AvailableToolInfo[]>();
	for (const tool of visible) {
		const key = tool.source || "extension";
		groups.set(key, [...(groups.get(key) ?? []), tool]);
	}
	const groupLabel = (source: string) =>
		source === "__unloaded__"
			? t("settings.presets.unloadedTools")
			: source === "builtin"
				? t("settings.presets.sourceBuiltin")
				: source === "mcp"
					? t("settings.presets.sourceMcp")
					: source;

	return (
		<div className="space-y-3">
			<p className="text-xs text-muted-foreground">{t("profiles.editor.toolsHint")}</p>
			<div className="flex items-center gap-2">
				<div className="relative flex-1">
					<Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
					<Input
						aria-label={t("profiles.editor.searchTools")}
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("profiles.editor.searchTools")}
						className="h-8 pl-8 text-xs"
					/>
				</div>
				<div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
					<Switch id="pf-changed-only" checked={changedOnly} onCheckedChange={setChangedOnly} />
					<label htmlFor="pf-changed-only">{t("profiles.editor.changedOnly")}</label>
				</div>
			</div>
			{[...groups.entries()].map(([source, list]) => (
				<div key={source}>
					<button
						type="button"
						onClick={() => setCollapsed((c) => ({ ...c, [source]: !c[source] }))}
						className="mb-1.5 flex items-center gap-1 text-[11px] font-medium uppercase tracking-wide text-muted-foreground hover:text-foreground"
					>
						{collapsed[source] ? <ChevronRight className="size-3" /> : <ChevronDown className="size-3" />}
						{groupLabel(source)}
						<span className="font-normal normal-case">({list.length})</span>
					</button>
					{!collapsed[source] && (
						<div className="divide-y rounded-md border">
							{list.map((tool) => {
								const ownerFeature =
									tool.feature && tool.feature !== "edit" ? features.find((f) => f.id === tool.feature) : undefined;
								const controlledBy: { label: string; tab: Tab } | undefined = required.has(tool.name)
									? undefined
									: tool.feature === "edit"
										? { label: t("profiles.fields.editTool"), tab: "workMode" }
										: SHELL_TOOLS.has(tool.name)
											? { label: t("profiles.fields.shell"), tab: "workMode" }
											: ownerFeature
												? { label: featureLabel(ownerFeature, t), tab: "features" }
												: undefined;
								return (
									<div key={tool.name} className="flex items-center justify-between gap-3 px-3 py-2">
										<div className="min-w-0">
											<div className="flex items-center gap-1.5">
												<code className="text-xs font-medium">{tool.name}</code>
												{source === "__unloaded__" && (
													<Badge variant="outline" className="text-[10px]">
														{t("settings.presets.notLoaded")}
													</Badge>
												)}
												{changed(tool.name) && <span className="size-1.5 rounded-full bg-primary" />}
											</div>
											{tool.description && (
												<p className="truncate text-[11px] text-muted-foreground">{tool.description}</p>
											)}
										</div>
										{required.has(tool.name) ? (
											<span className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
												<Lock className="size-3" />
												{t("settings.presets.requiredByMode")}
											</span>
										) : controlledBy ? (
											<button
												type="button"
												onClick={() => onGoTo(controlledBy.tab)}
												className="shrink-0 text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
											>
												{t("profiles.editor.controlledBy", { name: controlledBy.label })}
											</button>
										) : (
											<Switch
												aria-label={tool.name}
												checked={enabled(tool)}
												onCheckedChange={(on) => toggle(tool, on)}
											/>
										)}
									</div>
								);
							})}
						</div>
					)}
				</div>
			))}
			{groups.size === 0 && (
				<p className="py-6 text-center text-xs text-muted-foreground">{t("profiles.editor.noTools")}</p>
			)}
		</div>
	);
}

export function PromptTab({
	draft,
	onChange,
}: {
	draft: ProfileDraft;
	onChange: (patch: Partial<ProfileDraft>) => void;
}) {
	const { t } = useTranslation();
	const modes = useApp((s) => s.agentModes);
	const mode = modes.find((m) => m.id === draft.mode);
	const [advanced, setAdvanced] = useState(Boolean(draft.force));
	if (!mode || mode.promptSlots.length === 0)
		return <p className="text-sm text-muted-foreground">{t("settings.presets.modeOwnsPrompt")}</p>;
	return (
		<div className="space-y-4">
			{mode.promptSlots.map((slot) => {
				const defaultText = slot.defaultText ?? "";
				const value = draft.slots[slot.id] ?? defaultText;
				const modified = value.trim() !== defaultText.trim();
				const label =
					slot.id === "preamble"
						? t("settings.presets.slotPreamble")
						: slot.id === "append"
							? t("settings.presets.slotAppend")
							: slot.label;
				const description =
					slot.id === "preamble"
						? t("settings.presets.slotPreambleDescription")
						: slot.id === "append"
							? t("settings.presets.slotAppendDescription")
							: slot.description;
				return (
					<div key={slot.id} className="space-y-1">
						<div className="flex items-center justify-between gap-2">
							<span className="text-xs font-medium">{label}</span>
							{modified && (
								<button
									type="button"
									onClick={() => {
										const slots = { ...draft.slots };
										delete slots[slot.id];
										onChange({ slots });
									}}
									className="text-[11px] text-muted-foreground hover:text-foreground"
								>
									{t("settings.presets.resetSlot")}
								</button>
							)}
						</div>
						{description && <p className="text-xs text-muted-foreground">{description}</p>}
						<Textarea
							aria-label={label}
							rows={defaultText ? 8 : 3}
							value={value}
							onChange={(e) => onChange({ slots: { ...draft.slots, [slot.id]: e.target.value } })}
							placeholder={t("settings.presets.slotPlaceholder")}
							className="font-mono text-xs"
						/>
					</div>
				);
			})}
			{mode.allowForcePrompt && (
				<div>
					<button
						type="button"
						onClick={() => setAdvanced((v) => !v)}
						className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
					>
						{advanced ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
						{t("settings.presets.advancedPrompt")}
					</button>
					{advanced && (
						<div className="mt-2 space-y-1.5">
							<p className="text-xs text-muted-foreground">{t("settings.presets.forcePromptHint")}</p>
							<Textarea
								rows={5}
								value={draft.force}
								onChange={(e) => onChange({ force: e.target.value })}
								placeholder="{{tools}}\n\n{{contextFiles}}"
								className="font-mono text-xs"
							/>
						</div>
					)}
				</div>
			)}
		</div>
	);
}
