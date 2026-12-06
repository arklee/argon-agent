import type { ArgonSettings, TranscriptionSource } from "@argon/shared";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Choice, Group, Row } from "@/components/settings/parts";
import { getClient, useApp } from "@/stores/app";
import { useSettings } from "@/stores/settings";

type Setting = NonNullable<ArgonSettings["transcriptionSource"]>;
const SOURCES: TranscriptionSource[] = ["chatgpt", "openai", "xai", "gemini"];

/** Voice dictation's speech-to-text source (decisions D38). Shown when the backend can transcribe. */
export function DictationSettingsGroup() {
	const { t } = useTranslation();
	const connection = useApp((s) => s.connection);
	const supported = connection?.status === "connected" && connection.capabilities.includes("audio.transcribe");
	const value: Setting = useSettings((s) => s.settings?.argon.transcriptionSource) ?? "auto";
	const updateArgon = useSettings((s) => s.updateArgon);
	const [status, setStatus] = useState<{ source?: TranscriptionSource; sources?: TranscriptionSource[] }>();

	// biome-ignore lint/correctness/useExhaustiveDependencies: re-check after the setting changes
	useEffect(() => {
		if (!supported) {
			setStatus(undefined);
			return;
		}
		let live = true;
		const check = () =>
			getClient()
				.request("audio.transcriptionStatus", {})
				.then((r) => live && setStatus(r))
				.catch(() => live && setStatus({}));
		void check();
		const off = getClient().onGlobalEvent((event) => {
			if (event.type === "providers_changed") void check();
		});
		return () => {
			live = false;
			off();
		};
	}, [supported, value]);

	if (!supported) return null;
	// Older backends do not list sources: then only the one in use is known to work.
	const available = status?.sources ?? (status?.source ? [status.source] : []);
	const label = (source: TranscriptionSource) =>
		t(`settings.general.dictationSources.${source}`, { defaultValue: source });
	const description =
		status === undefined
			? t("settings.general.dictationDescription")
			: available.length === 0
				? t("settings.general.dictationNone")
				: status.source
					? t("settings.general.dictationUsing", { source: label(status.source) })
					: t("settings.general.dictationDescription");

	return (
		<Group title={t("settings.general.dictation")}>
			<Row label={t("settings.general.dictationSource")} description={description}>
				<Choice
					ariaLabel={t("settings.general.dictationSource")}
					value={value}
					options={[
						{ value: "auto", label: t("settings.general.dictationAuto") },
						...SOURCES.map((source) => ({
							value: source,
							label: available.includes(source)
								? label(source)
								: t("settings.general.dictationUnavailable", { source: label(source) }),
							disabled: !available.includes(source) && value !== source,
						})),
					]}
					onChange={(next) => void updateArgon({ transcriptionSource: next })}
				/>
			</Row>
		</Group>
	);
}
