import type {
	AgentModeInfo,
	AgentPreset,
	AvailableToolInfo,
	ModelFeatureInfo,
	ModePromptSlot,
	PresetEditTool,
	ToolPresetInfo,
} from "@argon/shared";
import { ChevronDown, ChevronRight, Copy, Pencil, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Choice, Group, Loading, Row } from "@/components/settings/parts";
import { presetDescription, presetLabel } from "@/components/ToolPresetPicker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import type { t as translate } from "@/i18n";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";
import { useSettings } from "@/stores/settings";

function slugifyId(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
}

function splitCsv(raw: string): string[] | undefined {
	const items = raw
		.split(",")
		.map((s) => s.trim())
		.filter(Boolean);
	return items.length > 0 ? items : undefined;
}

type ToolOverrideState = "default" | "include" | "exclude";
type FeatureOverrideState = "auto" | "on" | "off";

const KNOWN_FEATURES = ["codex-compact", "codex-web-run", "codex-imagegen", "web-search"] as const;
type KnownFeature = (typeof KNOWN_FEATURES)[number];

function isKnownFeature(id: string): id is KnownFeature {
	return (KNOWN_FEATURES as readonly string[]).includes(id);
}

function featureLabel(feature: ModelFeatureInfo, t: typeof translate): string {
	return isKnownFeature(feature.id) ? t(`settings.presets.featureLabels.${feature.id}`) : feature.label;
}

function featureDescription(feature: ModelFeatureInfo, t: typeof translate): string | undefined {
	return isKnownFeature(feature.id) ? t(`settings.presets.featureDescriptions.${feature.id}`) : feature.description;
}

/** Small segmented control shared by tool and feature overrides. */
function Segmented<T extends string>({
	value,
	options,
	onChange,
}: {
	value: T;
	options: { value: T; label: string; disabled?: boolean; tone?: "on" | "off" }[];
	onChange: (value: T) => void;
}) {
	return (
		<div className="flex shrink-0 items-center rounded-md border p-0.5 text-[11px]">
			{options.map((option) => (
				<button
					key={option.value}
					type="button"
					disabled={option.disabled}
					onClick={() => onChange(option.value)}
					className={cn(
						"rounded px-2 py-0.5 transition-colors disabled:opacity-40",
						value === option.value
							? option.tone === "on"
								? "bg-primary text-primary-foreground"
								: option.tone === "off"
									? "bg-destructive text-destructive-foreground"
									: "bg-muted font-medium text-foreground"
							: "text-muted-foreground hover:text-foreground",
					)}
				>
					{option.label}
				</button>
			))}
		</div>
	);
}

function modeLabel(mode: AgentModeInfo, t: typeof translate): string {
	switch (mode.id) {
		case "classic":
			return t("presets.labels.classic");
		case "codemode":
			return t("presets.labels.codemode");
		case "codemode_only":
			return t("presets.labels.codemode_only");
		case "passthrough":
			return t("presets.labels.passthrough");
		default:
			return mode.label;
	}
}

function slotLabel(slot: ModePromptSlot, t: typeof translate): string {
	if (slot.id === "preamble") return t("settings.presets.slotPreamble");
	if (slot.id === "append") return t("settings.presets.slotAppend");
	return slot.label;
}

function slotDescription(slot: ModePromptSlot, t: typeof translate): string | undefined {
	if (slot.id === "preamble") return t("settings.presets.slotPreambleDescription");
	if (slot.id === "append") return t("settings.presets.slotAppendDescription");
	return slot.description;
}

export function PresetsSection() {
	const { t } = useTranslation();
	const argon = useSettings((s) => s.settings?.argon);
	const updateArgon = useSettings((s) => s.updateArgon);
	const presets = useApp((s) => s.toolPresets);
	const modes = useApp((s) => s.agentModes);
	const tools = useApp((s) => s.availableTools);
	const features = useApp((s) => s.presetFeatures);
	const refreshToolPresets = useApp((s) => s.refreshToolPresets);
	const savePreset = useApp((s) => s.savePreset);
	const deletePreset = useApp((s) => s.deletePreset);

	const [editing, setEditing] = useState<{ initial?: AgentPreset; isNew: boolean } | undefined>();

	useEffect(() => {
		void refreshToolPresets();
	}, [refreshToolPresets]);

	if (!argon) return <Loading />;

	const enabled = argon.presetsEnabled !== false;
	const builtinPresets = presets.filter((p) => p.builtin);
	const userPresets = presets.filter((p) => !p.builtin);

	const startNew = () => {
		setEditing({
			isNew: true,
			initial: { id: "", name: "", mode: "classic" },
		});
	};

	const startDuplicate = (source: ToolPresetInfo) => {
		const baseName = `${presetLabel(source.id, presets, t)} Copy`;
		setEditing({
			isNew: true,
			initial: {
				id: `${source.id}-custom`,
				name: baseName,
				description: presetDescription(source, t),
				mode: source.mode ?? "classic",
				...(source.prompt ? { prompt: structuredClone(source.prompt) } : {}),
				...(source.tools ? { tools: structuredClone(source.tools) } : {}),
				...(source.match ? { match: structuredClone(source.match) } : {}),
				...(source.editTool ? { editTool: source.editTool } : {}),
				...(source.features ? { features: { ...source.features } } : {}),
			},
		});
	};

	const startEdit = (source: ToolPresetInfo) => {
		setEditing({
			isNew: false,
			initial: {
				id: source.id,
				name: source.label,
				description: source.description,
				mode: source.mode ?? "classic",
				...(source.prompt ? { prompt: structuredClone(source.prompt) } : {}),
				...(source.tools ? { tools: structuredClone(source.tools) } : {}),
				...(source.match ? { match: structuredClone(source.match) } : {}),
				...(source.editTool ? { editTool: source.editTool } : {}),
				...(source.features ? { features: { ...source.features } } : {}),
			},
		});
	};

	return (
		<>
			<Group title={t("settings.presets.system")}>
				<Row label={t("settings.presets.enable")} description={t("settings.presets.enableDescription")}>
					<Switch checked={enabled} onCheckedChange={(checked) => void updateArgon({ presetsEnabled: checked })} />
				</Row>
			</Group>

			{enabled && (
				<>
					<Group title={t("settings.presets.custom")}>
						<div className="flex items-center justify-between py-2">
							<p className="text-xs text-muted-foreground">{t("settings.presets.customDescription")}</p>
							<Button size="sm" variant="outline" onClick={startNew}>
								<Plus className="mr-1 size-3.5" />
								{t("settings.presets.new")}
							</Button>
						</div>
						{userPresets.length === 0 ? (
							<p className="py-3 text-xs text-muted-foreground">{t("settings.presets.noneCustom")}</p>
						) : (
							userPresets.map((preset) => (
								<div key={preset.id} className="flex items-center justify-between gap-4 py-3">
									<div className="min-w-0">
										<div className="flex items-center gap-2">
											<span className="truncate text-sm font-medium">{preset.label}</span>
											{preset.mode && (
												<Badge variant="secondary" className="text-[10px]">
													{modes.find((m) => m.id === preset.mode)
														? modeLabel(modes.find((m) => m.id === preset.mode)!, t)
														: preset.mode}
												</Badge>
											)}
											{preset.unsandboxed && (
												<Badge
													variant="outline"
													className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:text-amber-300"
												>
													{t("presets.unsandboxed")}
												</Badge>
											)}
										</div>
										{preset.description && <p className="mt-0.5 text-xs text-muted-foreground">{preset.description}</p>}
									</div>
									<div className="flex shrink-0 items-center gap-1">
										<Button
											variant="ghost"
											size="icon-xs"
											title={t("settings.presets.edit")}
											aria-label={t("settings.presets.edit")}
											onClick={() => startEdit(preset)}
										>
											<Pencil />
										</Button>
										<Button
											variant="ghost"
											size="icon-xs"
											title={t("settings.presets.delete")}
											aria-label={t("settings.presets.delete")}
											onClick={() => void deletePreset(preset.id)}
										>
											<Trash2 />
										</Button>
									</div>
								</div>
							))
						)}
					</Group>

					<Group title={t("settings.presets.builtin")}>
						{builtinPresets.map((preset) => (
							<div key={preset.id} className="flex items-center justify-between gap-4 py-3">
								<div className="min-w-0">
									<div className="flex items-center gap-2">
										<span className="truncate text-sm font-medium">{presetLabel(preset.id, presets, t)}</span>
										{preset.unsandboxed && (
											<Badge
												variant="outline"
												className="border-amber-500/40 bg-amber-500/10 text-[10px] text-amber-700 dark:text-amber-300"
											>
												{t("presets.unsandboxed")}
											</Badge>
										)}
									</div>
									<p className="mt-0.5 text-xs text-muted-foreground">{presetDescription(preset, t)}</p>
								</div>
								<Button variant="ghost" size="sm" className="shrink-0" onClick={() => startDuplicate(preset)}>
									<Copy className="mr-1 size-3.5" />
									{t("settings.presets.duplicate")}
								</Button>
							</div>
						))}
					</Group>
				</>
			)}

			{editing && (
				<PresetEditorDialog
					open
					isNew={editing.isNew}
					initial={editing.initial}
					modes={modes}
					tools={tools}
					features={features}
					onOpenChange={(open) => !open && setEditing(undefined)}
					onSave={async (preset) => {
						const ok = await savePreset(preset);
						if (ok) setEditing(undefined);
					}}
				/>
			)}
		</>
	);
}

function PresetEditorDialog({
	open,
	isNew,
	initial,
	modes,
	tools,
	features,
	onOpenChange,
	onSave,
}: {
	open: boolean;
	isNew: boolean;
	initial?: AgentPreset;
	modes: readonly AgentModeInfo[];
	tools: readonly AvailableToolInfo[];
	features: readonly ModelFeatureInfo[];
	onOpenChange: (open: boolean) => void;
	onSave: (preset: AgentPreset) => Promise<void>;
}) {
	const { t } = useTranslation();
	const [name, setName] = useState(initial?.name ?? "");
	const [id, setId] = useState(initial?.id ?? "");
	const [idEdited, setIdEdited] = useState(!isNew || Boolean(initial?.id));
	const [description, setDescription] = useState(initial?.description ?? "");
	const [modeId, setModeId] = useState(initial?.mode ?? modes[0]?.id ?? "classic");
	const [slots, setSlots] = useState<Record<string, string>>(initial?.prompt?.slots ?? {});
	const [forcePrompt, setForcePrompt] = useState(initial?.prompt?.force ?? "");
	const [showAdvancedPrompt, setShowAdvancedPrompt] = useState(Boolean(initial?.prompt?.force));
	const [included, setIncluded] = useState<string[]>(initial?.tools?.include ?? []);
	const [excluded, setExcluded] = useState<string[]>(initial?.tools?.exclude ?? []);
	const [editTool, setEditTool] = useState<PresetEditTool>(initial?.editTool ?? "auto");
	const [featureOverrides, setFeatureOverrides] = useState<Record<string, boolean>>(initial?.features ?? {});
	const [providersText, setProvidersText] = useState(initial?.match?.providers?.join(", ") ?? "");
	const [modelsText, setModelsText] = useState(initial?.match?.models?.join(", ") ?? "");
	const [saving, setSaving] = useState(false);

	const selectedMode = useMemo(() => modes.find((m) => m.id === modeId), [modes, modeId]);
	const requiredSet = useMemo(() => new Set(selectedMode?.requiredTools ?? []), [selectedMode]);

	const groupedTools = useMemo(() => {
		const knownNames = new Set(tools.map((tool) => tool.name));
		const groups = new Map<string, AvailableToolInfo[]>();
		for (const tool of tools) {
			// Edit tools and model-specific feature tools have their own controls (D29 revision).
			if (tool.feature) continue;
			const groupKey = tool.source || "extension";
			const list = groups.get(groupKey) ?? [];
			list.push(tool);
			groups.set(groupKey, list);
		}
		// Preserve any configured tool names that are not currently loaded.
		const unloaded = [...new Set([...included, ...excluded])].filter((name) => !knownNames.has(name));
		if (unloaded.length > 0) {
			groups.set(
				"__unloaded__",
				unloaded.map((name) => ({ name, description: "", source: "__unloaded__" })),
			);
		}
		return [...groups.entries()];
	}, [tools, included, excluded]);

	const getToolState = (toolName: string): ToolOverrideState => {
		if (included.includes(toolName)) return "include";
		if (excluded.includes(toolName)) return "exclude";
		return "default";
	};

	const setToolState = (toolName: string, state: ToolOverrideState) => {
		setIncluded((prev) =>
			state === "include" ? [...new Set([...prev, toolName])] : prev.filter((x) => x !== toolName),
		);
		setExcluded((prev) =>
			state === "exclude" ? [...new Set([...prev, toolName])] : prev.filter((x) => x !== toolName),
		);
	};

	const hasEditChoice = tools.some((tool) => tool.feature === "edit");
	const featureState = (featureId: string): FeatureOverrideState =>
		featureId in featureOverrides ? (featureOverrides[featureId] ? "on" : "off") : "auto";
	const setFeatureState = (featureId: string, state: FeatureOverrideState) => {
		setFeatureOverrides((prev) => {
			const next = { ...prev };
			if (state === "auto") delete next[featureId];
			else next[featureId] = state === "on";
			return next;
		});
	};

	const handleNameChange = (next: string) => {
		setName(next);
		if (isNew && !idEdited) setId(slugifyId(next));
	};

	const handleSubmit = async () => {
		const trimmedId = id.trim();
		const trimmedName = name.trim();
		if (!trimmedId || !trimmedName) return;
		const cleanSlots: Record<string, string> = {};
		const defaultBySlot = new Map(selectedMode?.promptSlots.map((s) => [s.id, (s.defaultText ?? "").trim()]) ?? []);
		for (const [k, v] of Object.entries(slots)) {
			const trimmed = v.trim();
			if (!trimmed) continue;
			if (defaultBySlot.has(k) && trimmed === defaultBySlot.get(k)) continue;
			cleanSlots[k] = v;
		}
		const hasPrompt = Object.keys(cleanSlots).length > 0 || Boolean(forcePrompt.trim());
		const providers = splitCsv(providersText);
		const models = splitCsv(modelsText);
		const preset: AgentPreset = {
			id: trimmedId,
			name: trimmedName,
			...(description.trim() ? { description: description.trim() } : {}),
			mode: modeId,
			...(hasPrompt
				? {
						prompt: {
							...(Object.keys(cleanSlots).length > 0 ? { slots: cleanSlots } : {}),
							...(forcePrompt.trim() ? { force: forcePrompt } : {}),
						},
					}
				: {}),
			...(included.length > 0 || excluded.length > 0
				? {
						tools: {
							...(included.length > 0 ? { include: included } : {}),
							...(excluded.length > 0 ? { exclude: excluded } : {}),
						},
					}
				: {}),
			...(providers || models ? { match: { ...(providers ? { providers } : {}), ...(models ? { models } : {}) } } : {}),
			// Always sent explicitly: a missing key means "keep the stored value" on the backend.
			...(hasEditChoice ? { editTool } : {}),
			...(features.length > 0 ? { features: featureOverrides } : {}),
		};
		setSaving(true);
		try {
			await onSave(preset);
		} finally {
			setSaving(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="flex max-h-[85vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
				<DialogHeader className="border-b px-6 py-4">
					<DialogTitle>{isNew ? t("settings.presets.newTitle") : t("settings.presets.editTitle")}</DialogTitle>
					<DialogDescription className="text-xs">{t("settings.presets.editorDescription")}</DialogDescription>
				</DialogHeader>

				<div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-4">
					<div className="grid grid-cols-2 gap-3">
						<div className="space-y-1">
							<label htmlFor="preset-name" className="text-xs font-medium">
								{t("settings.presets.name")}
							</label>
							<Input
								id="preset-name"
								value={name}
								onChange={(e) => handleNameChange(e.target.value)}
								placeholder={t("settings.presets.namePlaceholder")}
							/>
						</div>
						<div className="space-y-1">
							<label htmlFor="preset-id" className="text-xs font-medium">
								{t("settings.presets.id")}
							</label>
							<Input
								id="preset-id"
								value={id}
								disabled={!isNew}
								onChange={(e) => {
									setIdEdited(true);
									setId(e.target.value);
								}}
								placeholder="my-preset"
								className="font-mono text-xs"
							/>
						</div>
					</div>

					<div className="space-y-1">
						<label htmlFor="preset-description" className="text-xs font-medium">
							{t("settings.presets.descriptionLabel")}
						</label>
						<Input
							id="preset-description"
							value={description}
							onChange={(e) => setDescription(e.target.value)}
							placeholder={t("settings.presets.descriptionPlaceholder")}
						/>
					</div>

					<div className="space-y-2">
						<div className="flex items-center justify-between gap-4">
							<div>
								<div className="text-xs font-medium">{t("settings.presets.mode")}</div>
								{selectedMode?.description && (
									<div className="text-xs text-muted-foreground">{selectedMode.description}</div>
								)}
							</div>
							<Choice
								ariaLabel={t("settings.presets.mode")}
								value={modeId}
								options={modes.map((m) => ({ value: m.id, label: modeLabel(m, t) }))}
								onChange={setModeId}
							/>
						</div>
						{selectedMode?.unsandboxed && (
							<div className="flex items-start gap-2 rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
								<ShieldAlert className="mt-0.5 size-4 shrink-0" />
								<span>{t("settings.presets.unsandboxedWarning")}</span>
							</div>
						)}
					</div>

					{/* Prompt customization slots declared by the selected mode */}
					<div className="space-y-3 border-t pt-4">
						<div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
							{t("settings.presets.promptSection")}
						</div>
						{!selectedMode || selectedMode.promptSlots.length === 0 ? (
							<p className="text-xs text-muted-foreground">{t("settings.presets.modeOwnsPrompt")}</p>
						) : (
							<>
								{selectedMode.promptSlots.map((slot) => {
									const defaultText = slot.defaultText ?? "";
									const value = slots[slot.id] ?? defaultText;
									const isModified = value.trim() !== defaultText.trim();
									return (
										<div key={slot.id} className="space-y-1">
											<div className="flex items-center justify-between gap-2">
												<label htmlFor={`preset-slot-${slot.id}`} className="text-xs font-medium">
													{slotLabel(slot, t)}
												</label>
												{isModified ? (
													<button
														type="button"
														onClick={() =>
															setSlots((prev) => {
																const next = { ...prev };
																delete next[slot.id];
																return next;
															})
														}
														className="text-[11px] text-muted-foreground hover:text-foreground"
													>
														{t("settings.presets.resetSlot")}
													</button>
												) : defaultText ? (
													<span className="text-[11px] text-muted-foreground">
														{t("settings.presets.slotUsingDefault")}
													</span>
												) : null}
											</div>
											{slotDescription(slot, t) && (
												<p className="text-xs text-muted-foreground">{slotDescription(slot, t)}</p>
											)}
											<Textarea
												id={`preset-slot-${slot.id}`}
												rows={defaultText ? 5 : 3}
												value={value}
												onChange={(e) => setSlots((prev) => ({ ...prev, [slot.id]: e.target.value }))}
												placeholder={t("settings.presets.slotPlaceholder")}
												className="font-mono text-xs"
											/>
										</div>
									);
								})}

								{selectedMode.allowForcePrompt && (
									<div className="pt-1">
										<button
											type="button"
											onClick={() => setShowAdvancedPrompt((v) => !v)}
											className="flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
										>
											{showAdvancedPrompt ? (
												<ChevronDown className="size-3.5" />
											) : (
												<ChevronRight className="size-3.5" />
											)}
											{t("settings.presets.advancedPrompt")}
										</button>
										{showAdvancedPrompt && (
											<div className="mt-2 space-y-1.5">
												<p className="text-xs text-muted-foreground">{t("settings.presets.forcePromptHint")}</p>
												<Textarea
													rows={4}
													value={forcePrompt}
													onChange={(e) => setForcePrompt(e.target.value)}
													placeholder="{{tools}}\n\n{{contextFiles}}"
													className="font-mono text-xs"
												/>
											</div>
										)}
									</div>
								)}
							</>
						)}
					</div>

					{/* Tool selection */}
					{!selectedMode?.ownsTools && (
						<div className="space-y-3 border-t pt-4">
							<div>
								<div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
									{t("settings.presets.toolsSection")}
								</div>
								<p className="mt-0.5 text-xs text-muted-foreground">{t("settings.presets.toolsDescription")}</p>
							</div>
							{hasEditChoice && (
								<div className="flex items-center justify-between gap-4 rounded-md border px-3 py-2">
									<div className="min-w-0">
										<div className="text-xs font-medium">{t("settings.presets.editTool")}</div>
										<p className="text-[11px] text-muted-foreground">{t("settings.presets.editToolDescription")}</p>
									</div>
									<Segmented
										value={editTool}
										onChange={setEditTool}
										options={[
											{ value: "auto", label: t("settings.presets.editToolAuto") },
											{ value: "edit", label: "edit + write" },
											{ value: "apply_patch", label: "apply_patch" },
										]}
									/>
								</div>
							)}
							<div className="space-y-3">
								{groupedTools.map(([source, list]) => (
									<div key={source} className="space-y-1.5">
										<div className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
											{source === "__unloaded__"
												? t("settings.presets.unloadedTools")
												: source === "builtin"
													? t("settings.presets.sourceBuiltin")
													: source === "mcp"
														? t("settings.presets.sourceMcp")
														: source}
										</div>
										<div className="divide-y rounded-md border">
											{list.map((tool) => {
												const isRequired = requiredSet.has(tool.name);
												const state = getToolState(tool.name);
												return (
													<div key={tool.name} className="flex items-center justify-between gap-3 px-3 py-2">
														<div className="min-w-0">
															<div className="flex items-center gap-1.5">
																<code className="text-xs font-medium">{tool.name}</code>
																{isRequired && (
																	<Badge variant="secondary" className="text-[10px]">
																		{t("settings.presets.requiredByMode")}
																	</Badge>
																)}
																{source === "__unloaded__" && (
																	<Badge variant="outline" className="text-[10px]">
																		{t("settings.presets.notLoaded")}
																	</Badge>
																)}
															</div>
															{tool.description && (
																<p className="truncate text-[11px] text-muted-foreground">{tool.description}</p>
															)}
														</div>
														<Segmented
															value={state}
															onChange={(option) => setToolState(tool.name, option)}
															options={[
																{ value: "default", label: t("settings.presets.toolState.default") },
																{ value: "include", label: t("settings.presets.toolState.include"), tone: "on" },
																{
																	value: "exclude",
																	label: t("settings.presets.toolState.exclude"),
																	tone: "off",
																	disabled: isRequired,
																},
															]}
														/>
													</div>
												);
											})}
										</div>
									</div>
								))}
							</div>
						</div>
					)}

					{/* Model-specific features (D29 revision) */}
					{features.length > 0 && (
						<div className="space-y-3 border-t pt-4">
							<div>
								<div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
									{t("settings.presets.featuresSection")}
								</div>
								<p className="mt-0.5 text-xs text-muted-foreground">{t("settings.presets.featuresDescription")}</p>
							</div>
							<div className="divide-y rounded-md border">
								{features.map((feature) => {
									const yielded = Boolean(selectedMode?.ownsTools) && feature.kind === "replacement";
									const description = featureDescription(feature, t);
									return (
										<div key={feature.id} className="flex items-center justify-between gap-3 px-3 py-2">
											<div className={cn("min-w-0", yielded && "opacity-60")}>
												<div className="flex items-center gap-1.5">
													<span className="text-xs font-medium">{featureLabel(feature, t)}</span>
													{feature.tools.map((name) => (
														<code key={name} className="text-[10px] text-muted-foreground">
															{name}
														</code>
													))}
												</div>
												{description && <p className="text-[11px] text-muted-foreground">{description}</p>}
												<p className="text-[11px] text-muted-foreground">
													{yielded
														? t("settings.presets.featureYielded")
														: feature.inScope === undefined
															? t("settings.presets.featureAutoHint")
															: feature.inScope
																? t("settings.presets.featureAutoOn")
																: t("settings.presets.featureAutoOff")}
												</p>
											</div>
											<Segmented
												value={yielded ? "off" : featureState(feature.id)}
												onChange={(state) => setFeatureState(feature.id, state)}
												options={[
													{ value: "auto", label: t("settings.presets.featureState.auto"), disabled: yielded },
													{ value: "on", label: t("settings.presets.featureState.on"), tone: "on", disabled: yielded },
													{
														value: "off",
														label: t("settings.presets.featureState.off"),
														tone: "off",
														disabled: yielded,
													},
												]}
											/>
										</div>
									);
								})}
							</div>
						</div>
					)}

					{/* Optional model match rules */}
					<div className="space-y-3 border-t pt-4">
						<div>
							<div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
								{t("settings.presets.matchSection")}
							</div>
							<p className="mt-0.5 text-xs text-muted-foreground">{t("settings.presets.matchDescription")}</p>
						</div>
						<div className="grid grid-cols-2 gap-3">
							<div className="space-y-1">
								<label htmlFor="preset-match-providers" className="text-xs font-medium">
									{t("settings.presets.matchProviders")}
								</label>
								<Input
									id="preset-match-providers"
									value={providersText}
									onChange={(e) => setProvidersText(e.target.value)}
									placeholder="openai, openai-codex"
									className="font-mono text-xs"
								/>
							</div>
							<div className="space-y-1">
								<label htmlFor="preset-match-models" className="text-xs font-medium">
									{t("settings.presets.matchModels")}
								</label>
								<Input
									id="preset-match-models"
									value={modelsText}
									onChange={(e) => setModelsText(e.target.value)}
									placeholder="gpt-5*, o3*"
									className="font-mono text-xs"
								/>
							</div>
						</div>
					</div>
				</div>

				<DialogFooter className="border-t px-6 py-3">
					<Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
						{t("common.cancel")}
					</Button>
					<Button size="sm" disabled={saving || !id.trim() || !name.trim()} onClick={() => void handleSubmit()}>
						{t("common.save")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
