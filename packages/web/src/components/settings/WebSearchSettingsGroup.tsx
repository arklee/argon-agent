import type { WebSearchSettings } from "@argon/shared";
import { useTranslation } from "react-i18next";
import { ModelCombobox } from "@/components/ModelCombobox";
import { Choice, Group, Row } from "@/components/settings/parts";
import { Button } from "@/components/ui/button";
import { useApp } from "@/stores/app";
import { useSettings } from "@/stores/settings";

export function WebSearchSettingsGroup() {
	const { t } = useTranslation();
	const webSearch = useSettings((s) => s.settings?.argon.webSearch) ?? {};
	const updateArgon = useSettings((s) => s.updateArgon);
	const models = useApp((s) => s.models);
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
				<Row label={t("settings.general.webSearchModel")} description={t("settings.general.webSearchModelDescription")}>
					{models.length === 0 ? (
						<Button variant="outline" size="sm" onClick={() => show("accounts")}>
							{t("settings.general.connectProvider")}
						</Button>
					) : (
						<ModelCombobox
							value={webSearch.model}
							placeholder={t("settings.general.notSet")}
							onChange={(model) => patchWebSearch({ mode: "model", model })}
							manageProviders={false}
							className="max-w-64 border shadow-xs"
						/>
					)}
				</Row>
			)}
		</Group>
	);
}
