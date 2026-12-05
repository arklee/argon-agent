import type { SessionState, ToolPresetId, ToolPresetInfo } from "@argon/shared";
import { Blocks, Clock, ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toolbarButton } from "@/components/SessionControls";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { t as translate } from "@/i18n";
import { useApp } from "@/stores/app";

/** Built-in presets have translated labels; user or extension presets use their own label. */
export function presetLabel(id: ToolPresetId, presets: readonly ToolPresetInfo[], t: typeof translate): string {
	switch (id) {
		case "classic":
			return t("presets.labels.classic");
		case "codemode":
			return t("presets.labels.codemode");
		case "codemode_only":
			return t("presets.labels.codemode_only");
		case "passthrough":
			return t("presets.labels.passthrough");
		default:
			return presets.find((p) => p.id === id)?.label ?? id;
	}
}

export function presetDescription(preset: ToolPresetInfo, t: typeof translate): string {
	switch (preset.id) {
		case "classic":
			return t("presets.descriptions.classic");
		case "codemode":
			return t("presets.descriptions.codemode");
		case "codemode_only":
			return t("presets.descriptions.codemode_only");
		case "passthrough":
			return t("presets.descriptions.passthrough");
		default:
			return preset.description;
	}
}

/** Composer-toolbar picker for the session's tool preset (decisions D13, D29). Hidden when disabled or unsupported. */
export function ToolPresetPicker({ session }: { session: SessionState }) {
	const { t } = useTranslation();
	const presetsEnabled = useApp((s) => s.presetsEnabled);
	const presets = useApp((s) => s.toolPresets);
	const modes = useApp((s) => s.agentModes);
	const setToolPreset = useApp((s) => s.setToolPreset);
	if (!presetsEnabled || presets.length === 0 || !session.toolPreset) return null;
	const pending = Boolean(session.toolPresetPending);
	const current = presets.find((p) => p.id === session.toolPreset);
	const unsandboxed = Boolean(current?.unsandboxed);
	// Modes that own the tools take over editing tools and compaction from Argon (D29 revision, item 6).
	const yieldsTools = (preset: ToolPresetInfo | undefined) =>
		Boolean(preset && modes.find((m) => m.id === (preset.mode ?? preset.id))?.ownsTools);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button
					variant="ghost"
					size="sm"
					className={toolbarButton}
					title={`${t("presets.title")}: ${presetLabel(session.toolPreset, presets, t)}${unsandboxed ? ` (${t("presets.unsandboxed")})` : ""}${yieldsTools(current) ? ` (${t("presets.yielded")})` : ""}${pending ? ` (${t("presets.pending")})` : ""}`}
				>
					{pending ? (
						<Clock className="text-amber-600 dark:text-amber-400" />
					) : unsandboxed ? (
						<ShieldAlert className="text-amber-600 dark:text-amber-400" />
					) : (
						<Blocks />
					)}
					<span className="@max-xl/header:hidden">{presetLabel(session.toolPreset, presets, t)}</span>
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="w-80">
				<DropdownMenuLabel>{t("presets.title")}</DropdownMenuLabel>
				<DropdownMenuSeparator />
				<DropdownMenuRadioGroup value={session.toolPreset} onValueChange={(v) => void setToolPreset(v)}>
					{presets.map((preset) => (
						<DropdownMenuRadioItem key={preset.id} value={preset.id}>
							<div className="min-w-0">
								<div className="flex items-center gap-1.5">
									<span className="truncate">{presetLabel(preset.id, presets, t)}</span>
									{preset.unsandboxed && (
										<span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
											{t("presets.unsandboxed")}
										</span>
									)}
								</div>
								<div className="text-xs text-muted-foreground">{presetDescription(preset, t)}</div>
								{yieldsTools(preset) && (
									<div className="text-xs text-amber-700 dark:text-amber-300">{t("presets.yielded")}</div>
								)}
							</div>
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
				<DropdownMenuSeparator />
				<p className="px-2 py-1.5 text-xs text-muted-foreground">
					{pending ? `${t("presets.pending")}. ` : ""}
					{t("presets.applyNote")}
				</p>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
