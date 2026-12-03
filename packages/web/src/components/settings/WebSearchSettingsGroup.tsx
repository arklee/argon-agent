import type { ModelInfo, WebSearchSettings } from "@argon/shared";
import { useTranslation } from "react-i18next";
import { ModelCombobox } from "@/components/ModelCombobox";
import { Choice, Group, Row } from "@/components/settings/parts";
import { Button } from "@/components/ui/button";
import { useApp } from "@/stores/app";
import { useSettings } from "@/stores/settings";

/** Older backends don't send `webSearch`: offer every model then. */
const canSearch = (m: ModelInfo) => m.webSearch !== false;

export function WebSearchSettingsGroup() {
	const { t } = useTranslation();
	const webSearch = useSettings((s) => s.settings?.argon.webSearch) ?? {};
	const updateArgon = useSettings((s) => s.updateArgon);
	const models = useApp((s) => s.models);
	const searchable = models.some(canSearch);
	const selected = webSearch.model
		? models.find((m) => m.provider === webSearch.model?.provider && m.id === webSearch.model?.id)
		: undefined;
	const show = useSettings((s) => s.setSection);
	const mode: NonNullable<WebSearchSettings["mode"]> = webSearch.mode ?? "current";

	const patchWebSearch = (patch: Partial<WebSearchSettings>) => {
		void updateArgon({ webSearch: { ...webSearch, ...patch } });
	};

	return (
		<Group title={t("settings.general.webSearch")}>
			<Row
				label={t("settings.general.webSearchMode")}
				description={t(`settings.general.webSearchModeDescription.${mode}`)}
			>
				<Choice
					ariaLabel={t("settings.general.webSearchMode")}
					value={mode}
					options={[
						{ value: "current", label: t("settings.general.webSearchModeCurrent") },
						{ value: "model", label: t("settings.general.webSearchModeModel") },
					]}
					onChange={(next) => patchWebSearch({ mode: next as WebSearchSettings["mode"] })}
				/>
			</Row>

			{mode === "model" && (
				<Row
					label={t("settings.general.webSearchModel")}
					description={
						selected?.webSearch === false
							? t("settings.general.webSearchModelUnsupported")
							: t("settings.general.webSearchModelDescription")
					}
				>
					{!searchable ? (
						<Button variant="outline" size="sm" onClick={() => show("accounts")}>
							{t("settings.general.connectProvider")}
						</Button>
					) : (
						<ModelCombobox
							value={webSearch.model}
							placeholder={t("settings.general.notSet")}
							onChange={(model) => patchWebSearch({ mode: "model", model })}
							manageProviders={false}
							filter={canSearch}
							className="max-w-64 border shadow-xs"
						/>
					)}
				</Row>
			)}
		</Group>
	);
}
