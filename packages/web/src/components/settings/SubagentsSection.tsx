import type { ModelRef, SubagentSettings, ThinkingLevel } from "@argon/shared";
import { RotateCcw } from "lucide-react";
import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { ModelCombobox } from "@/components/ModelCombobox";
import { Choice, Group, Loading, Row } from "@/components/settings/parts";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { thinkingLevelLabel } from "@/lib/format";
import { useApp } from "@/stores/app";
import { useSettings } from "@/stores/settings";

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];
const INHERIT_VALUE = "__inherit__";

export function SubagentsSection() {
	const { t } = useTranslation();
	const supported = useApp(
		(s) => s.connection?.status === "connected" && s.connection.capabilities.includes("subagents"),
	);
	const settings = useSettings((s) => s.settings);
	const subagents = useSettings((s) => s.subagents);
	const cwd = useSettings((s) => s.cwd);
	const updateArgon = useSettings((s) => s.updateArgon);
	const refreshSubagents = useSettings((s) => s.refreshSubagents);

	useEffect(() => {
		if (supported) void refreshSubagents();
	}, [supported, refreshSubagents]);

	if (!supported) {
		return <p className="py-8 text-center text-sm text-muted-foreground">{t("settings.subagents.unsupported")}</p>;
	}
	if (!settings) return <Loading />;

	const current: SubagentSettings = settings.argon.subagents ?? {};
	const enableExtensions = current.enableExtensions !== false;
	const enableMcp = current.enableMcp !== false;
	const enableSkills = current.enableSkills !== false;

	const patchSubagents = (patch: Partial<SubagentSettings>) => {
		void updateArgon({ subagents: { ...current, ...patch } });
	};

	const setAgentModel = (agentName: string, model: ModelRef | undefined) => {
		const nextModels = { ...(current.models ?? {}) };
		if (model) nextModels[agentName] = model;
		else delete nextModels[agentName];
		patchSubagents({ models: nextModels });
	};

	const setAgentThinking = (agentName: string, value: string) => {
		const nextThinking = { ...(current.thinking ?? {}) };
		if (value === INHERIT_VALUE) delete nextThinking[agentName];
		else nextThinking[agentName] = value;
		patchSubagents({ thinking: nextThinking });
	};

	return (
		<>
			<Group title={t("settings.subagents.defaultsTitle")}>
				<Row
					label={t("settings.subagents.enableExtensions")}
					description={t("settings.subagents.enableExtensionsDesc")}
				>
					<Switch
						checked={enableExtensions}
						onCheckedChange={(checked) => patchSubagents({ enableExtensions: checked })}
					/>
				</Row>
				<Row label={t("settings.subagents.enableMcp")} description={t("settings.subagents.enableMcpDesc")}>
					<Switch checked={enableMcp} onCheckedChange={(checked) => patchSubagents({ enableMcp: checked })} />
				</Row>
				<Row label={t("settings.subagents.enableSkills")} description={t("settings.subagents.enableSkillsDesc")}>
					<Switch checked={enableSkills} onCheckedChange={(checked) => patchSubagents({ enableSkills: checked })} />
				</Row>
			</Group>

			<Group title={t("settings.subagents.agentsTitle")}>
				{subagents === undefined ? (
					<Loading />
				) : subagents.length === 0 ? (
					<p className="py-6 text-center text-sm text-muted-foreground">{t("settings.subagents.empty")}</p>
				) : (
					subagents.map((agent) => {
						const modelOverride = current.models?.[agent.name];
						const thinkingOverride = current.thinking?.[agent.name] ?? INHERIT_VALUE;
						const inheritThinkingLabel = agent.thinking
							? t("settings.subagents.inheritWith", { value: thinkingLevelLabel(agent.thinking, t) })
							: t("settings.subagents.inherit");
						return (
							<div key={agent.name} className="space-y-2.5 py-3">
								<div className="flex items-start justify-between gap-3">
									<div className="min-w-0">
										<div className="flex items-center gap-2">
											<span className="text-sm font-medium">{agent.name}</span>
											<span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
												{t(`settings.subagents.source.${agent.source}`)}
											</span>
											{agent.tools && (
												<span className="truncate font-mono text-[11px] text-muted-foreground">
													{agent.tools.join(", ")}
												</span>
											)}
										</div>
										{agent.description && <p className="mt-0.5 text-xs text-muted-foreground">{agent.description}</p>}
										{agent.warnings?.map((warning) => (
											<p key={warning} className="mt-1 text-xs text-amber-600 dark:text-amber-400">
												{warning}
											</p>
										))}
									</div>
								</div>

								<div className="flex flex-wrap items-center gap-2">
									<div className="flex min-w-0 flex-1 items-center gap-1.5">
										<ModelCombobox
											value={modelOverride}
											onChange={(model) => setAgentModel(agent.name, model)}
											placeholder={
												agent.model
													? t("settings.subagents.inheritWith", { value: agent.model })
													: t("settings.subagents.inheritModel")
											}
											cwd={cwd}
											manageProviders={false}
											align="start"
											className="w-full justify-between"
										/>
										{modelOverride && (
											<Button
												type="button"
												variant="ghost"
												size="icon-sm"
												title={t("settings.subagents.resetOverride")}
												aria-label={t("settings.subagents.resetOverride")}
												onClick={() => setAgentModel(agent.name, undefined)}
											>
												<RotateCcw className="size-3.5" />
											</Button>
										)}
									</div>
									<Choice
										value={thinkingOverride}
										onChange={(value) => setAgentThinking(agent.name, value)}
										ariaLabel={t("settings.subagents.thinkingLabel", { name: agent.name })}
										options={[
											{ value: INHERIT_VALUE, label: inheritThinkingLabel },
											...THINKING_LEVELS.map((level) => ({ value: level, label: thinkingLevelLabel(level, t) })),
										]}
									/>
								</div>
							</div>
						);
					})
				)}
			</Group>
		</>
	);
}
