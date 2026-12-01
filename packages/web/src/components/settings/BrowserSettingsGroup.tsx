import type { BrowserSettings } from "@argon/shared";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Choice, Group, Row } from "@/components/settings/parts";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useSettings } from "@/stores/settings";

export function BrowserSettingsGroup() {
	const { t } = useTranslation();
	const browser = useSettings((s) => s.settings?.argon.browser) ?? {};
	const updateArgon = useSettings((s) => s.updateArgon);
	const provider: NonNullable<BrowserSettings["provider"]> = browser.provider ?? "profile";

	const [cdpEndpoint, setCdpEndpoint] = useState(browser.cdpEndpoint ?? "");
	const [executablePath, setExecutablePath] = useState(browser.executablePath ?? "");

	useEffect(() => {
		setCdpEndpoint(browser.cdpEndpoint ?? "");
	}, [browser.cdpEndpoint]);

	useEffect(() => {
		setExecutablePath(browser.executablePath ?? "");
	}, [browser.executablePath]);

	const patchBrowser = (patch: Partial<BrowserSettings>) => {
		void updateArgon({ browser: { ...browser, ...patch } });
	};

	return (
		<Group title={t("settings.general.browser")}>
			<Row
				label={t("settings.general.browserProvider")}
				description={t(`settings.general.browserProviderDescription.${provider}`)}
			>
				<Choice
					ariaLabel={t("settings.general.browserProvider")}
					value={provider}
					options={[
						{ value: "profile", label: t("settings.general.browserProviderProfile") },
						{ value: "cdp", label: t("settings.general.browserProviderCdp") },
						{ value: "extension", label: t("settings.general.browserProviderExtension") },
					]}
					onChange={(next) => patchBrowser({ provider: next as BrowserSettings["provider"] })}
				/>
			</Row>

			{provider === "profile" && (
				<>
					<Row
						label={t("settings.general.browserHeadless")}
						description={t("settings.general.browserHeadlessDescription")}
					>
						<Switch checked={Boolean(browser.headless)} onCheckedChange={(headless) => patchBrowser({ headless })} />
					</Row>
					<Row
						label={t("settings.general.browserExecutable")}
						description={t("settings.general.browserExecutableDescription")}
					>
						<Input
							className="h-8 w-56 font-mono text-xs"
							value={executablePath}
							placeholder="/Applications/Google Chrome.app/..."
							onChange={(e) => setExecutablePath(e.target.value)}
							onBlur={() => {
								if (executablePath !== (browser.executablePath ?? "")) {
									patchBrowser({ executablePath });
								}
							}}
							onKeyDown={(e) => {
								if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
							}}
						/>
					</Row>
				</>
			)}

			{provider === "cdp" && (
				<Row
					label={t("settings.general.browserCdpEndpoint")}
					description={t("settings.general.browserCdpEndpointDescription")}
				>
					<Input
						className="h-8 w-56 font-mono text-xs"
						value={cdpEndpoint}
						placeholder="http://127.0.0.1:9222"
						onChange={(e) => setCdpEndpoint(e.target.value)}
						onBlur={() => {
							if (cdpEndpoint !== (browser.cdpEndpoint ?? "")) {
								patchBrowser({ cdpEndpoint });
							}
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
						}}
					/>
				</Row>
			)}
		</Group>
	);
}
