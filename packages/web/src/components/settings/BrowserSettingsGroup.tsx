import type { BrowserMode, BrowserSettings, BrowserStatus } from "@argon/shared";
import { Check, CircleAlert, CircleCheck, Copy, Loader2, RefreshCw } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Choice, Group, Row } from "@/components/settings/parts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { getClient, useApp } from "@/stores/app";
import { useSettings } from "@/stores/settings";

/** Re-probe the browser while the settings page shows it, so a window the user opens or closes shows up. */
const STATUS_POLL_MS = 5000;

export function BrowserSettingsGroup() {
	const modes = useApp((s) => s.hasCapability("browser.modes"));
	return modes ? <BrowserModesGroup /> : <LegacyBrowserSettingsGroup />;
}

function usePatchBrowser() {
	const browser = useSettings((s) => s.settings?.argon.browser) ?? {};
	const updateArgon = useSettings((s) => s.updateArgon);
	const patch = (next: Partial<BrowserSettings>) => updateArgon({ browser: { ...browser, ...next } });
	return { browser, patch };
}

/** A text input that saves on blur or Enter, and follows the stored value when it changes elsewhere. */
function SettingInput({
	value,
	placeholder,
	onSave,
}: {
	value: string | undefined;
	placeholder: string;
	onSave: (value: string) => void;
}) {
	const [draft, setDraft] = useState(value ?? "");
	useEffect(() => setDraft(value ?? ""), [value]);
	return (
		<Input
			className="h-8 w-56 font-mono text-xs"
			value={draft}
			placeholder={placeholder}
			onChange={(e) => setDraft(e.target.value)}
			onBlur={() => {
				if (draft !== (value ?? "")) onSave(draft);
			}}
			onKeyDown={(e) => {
				if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
			}}
		/>
	);
}

function BrowserModesGroup() {
	const { t } = useTranslation();
	const { browser, patch } = usePatchBrowser();
	const [status, setStatus] = useState<BrowserStatus | null>(null);
	const [loading, setLoading] = useState(false);
	const [launching, setLaunching] = useState(false);
	const [launchError, setLaunchError] = useState<string | null>(null);
	// Ignore responses that arrive after a newer request (settings changed or the user refreshed).
	const requestId = useRef(0);

	const refresh = useCallback(async () => {
		const id = ++requestId.current;
		setLoading(true);
		try {
			const next = await getClient().request("browser.status", {});
			if (id === requestId.current) setStatus(next);
		} catch (err) {
			if (id === requestId.current) setStatus(null);
			console.warn("browser.status failed", err);
		} finally {
			if (id === requestId.current) setLoading(false);
		}
	}, []);

	// Re-probe whenever the stored browser settings change.
	const settingsKey = JSON.stringify(browser);
	// biome-ignore lint/correctness/useExhaustiveDependencies: settingsKey is the trigger
	useEffect(() => {
		setLaunchError(null);
		void refresh();
	}, [settingsKey, refresh]);

	const mode: BrowserMode = status?.mode ?? browser.mode ?? "chrome";

	useEffect(() => {
		if (mode !== "chrome") return;
		const timer = setInterval(() => {
			if (document.visibilityState === "visible") void refresh();
		}, STATUS_POLL_MS);
		return () => clearInterval(timer);
	}, [mode, refresh]);

	const launch = async () => {
		setLaunching(true);
		setLaunchError(null);
		try {
			const next = await getClient().request("browser.launch", {});
			requestId.current++;
			setStatus(next);
		} catch (err) {
			setLaunchError(err instanceof Error ? err.message : String(err));
		} finally {
			setLaunching(false);
		}
	};

	// Writing `mode` supersedes the legacy fields on the backend; keep them untouched for older clients.
	const setMode = (next: BrowserMode) => void patch({ mode: next });
	const autoLaunch = status?.autoLaunch ?? browser.autoLaunch ?? true;

	return (
		<Group
			title={t("settings.general.browser")}
			actions={
				<Button
					variant="ghost"
					size="icon"
					className="size-6"
					aria-label={t("settings.browser.refresh")}
					title={t("settings.browser.refresh")}
					disabled={loading}
					onClick={() => void refresh()}
				>
					<RefreshCw className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
				</Button>
			}
		>
			<Row label={t("settings.browser.mode")} description={t(`settings.browser.modeDescription.${mode}`)}>
				<Choice
					ariaLabel={t("settings.browser.mode")}
					value={mode}
					options={[
						{ value: "chrome", label: t("settings.browser.modeChrome") },
						{ value: "headless", label: t("settings.browser.modeHeadless") },
						{ value: "extension", label: t("settings.browser.modeExtension") },
					]}
					onChange={setMode}
				/>
			</Row>

			{mode === "chrome" && (
				<>
					<StatusRow status={status} loading={loading && !status}>
						{status && !status.connected && status.canLaunch && (
							<Button size="sm" variant="outline" disabled={launching} onClick={() => void launch()}>
								{launching && <Loader2 className="size-3.5 animate-spin" />}
								{t("settings.browser.launch")}
							</Button>
						)}
					</StatusRow>
					{launchError && <ErrorNote text={launchError} />}
					{status?.launchCommand && <CommandRow command={status.launchCommand} />}
					<Row label={t("settings.browser.endpoint")} description={t("settings.browser.endpointDescription")}>
						<SettingInput
							value={browser.cdpEndpoint}
							placeholder="http://127.0.0.1:9222"
							onSave={(cdpEndpoint) => void patch({ cdpEndpoint })}
						/>
					</Row>
					<Row label={t("settings.browser.autoLaunch")} description={t("settings.browser.autoLaunchDescription")}>
						<Switch checked={autoLaunch} onCheckedChange={(next) => void patch({ autoLaunch: next })} />
					</Row>
				</>
			)}

			{mode === "extension" && <StatusRow status={status} loading={loading && !status} />}

			{mode !== "extension" && (
				<Row
					label={t("settings.general.browserExecutable")}
					description={
						status?.executablePath && !browser.executablePath
							? t("settings.browser.executableDetected", { path: status.executablePath })
							: t("settings.general.browserExecutableDescription")
					}
				>
					<SettingInput
						value={browser.executablePath}
						placeholder={t("settings.browser.executableAuto")}
						onSave={(executablePath) => void patch({ executablePath })}
					/>
				</Row>
			)}

			{mode !== "extension" && status?.profileDir && (
				<Row label={t("settings.browser.profile")} description={t("settings.browser.profileDescription")}>
					<span className="max-w-56 truncate font-mono text-xs text-muted-foreground" title={status.profileDir}>
						{status.profileDir}
					</span>
				</Row>
			)}
		</Group>
	);
}

function StatusRow({
	status,
	loading,
	children,
}: {
	status: BrowserStatus | null;
	loading: boolean;
	children?: ReactNode;
}) {
	const { t } = useTranslation();
	let description: string;
	let badge: ReactNode;
	if (loading) {
		description = t("settings.browser.checking");
		badge = <Loader2 className="size-4 animate-spin text-muted-foreground" />;
	} else if (!status) {
		description = t("settings.browser.statusUnavailable");
		badge = <Badge variant="outline">{t("settings.browser.unknown")}</Badge>;
	} else if (status.connected) {
		description =
			status.mode === "chrome"
				? t("settings.browser.connectedTo", {
						endpoint: status.endpoint ?? "",
						version: status.browserVersion ?? "Chrome",
					})
				: t("settings.browser.connectedExtension");
		badge = (
			<Badge variant="secondary" className="gap-1">
				<CircleCheck className="size-3 text-emerald-600 dark:text-emerald-400" />
				{t("settings.browser.connected")}
			</Badge>
		);
	} else {
		// The backend's (English) error only adds something when Argon cannot open the browser itself.
		description = status.canLaunch
			? t("settings.browser.notRunningLaunchable")
			: (status.error ?? t("settings.browser.notRunningManual"));
		badge = (
			<Badge variant="outline" className="gap-1">
				<CircleAlert className="size-3 text-muted-foreground" />
				{t("settings.browser.notConnected")}
			</Badge>
		);
	}
	return (
		<div className="flex items-center justify-between gap-6 py-3">
			<div className="min-w-0">
				<div className="text-sm">{t("settings.browser.status")}</div>
				<div className="mt-0.5 text-xs break-words text-muted-foreground">{description}</div>
			</div>
			<div className="flex shrink-0 items-center gap-2">
				{children}
				{badge}
			</div>
		</div>
	);
}

function CommandRow({ command }: { command: string }) {
	const { t } = useTranslation();
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(timer);
	}, [copied]);
	return (
		<div className="py-3">
			<div className="text-sm">{t("settings.browser.command")}</div>
			<div className="mt-0.5 text-xs text-muted-foreground">{t("settings.browser.commandDescription")}</div>
			<div className="mt-2 flex items-start gap-1 rounded-md bg-muted p-2">
				<code className="min-w-0 flex-1 font-mono text-xs break-all whitespace-pre-wrap select-all">{command}</code>
				<Button
					variant="ghost"
					size="icon"
					className="size-6 shrink-0"
					aria-label={t("settings.browser.copyCommand")}
					title={t("settings.browser.copyCommand")}
					onClick={() => {
						void navigator.clipboard.writeText(command).then(() => setCopied(true));
					}}
				>
					{copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
				</Button>
			</div>
		</div>
	);
}

function ErrorNote({ text }: { text: string }) {
	return (
		<div className="py-3">
			<pre className="rounded-md bg-destructive/10 p-2 font-mono text-xs break-all whitespace-pre-wrap text-destructive">
				{text}
			</pre>
		</div>
	);
}

/** Settings for backends without "browser.modes" (decisions D37 providers). */
function LegacyBrowserSettingsGroup() {
	const { t } = useTranslation();
	const { browser, patch } = usePatchBrowser();
	const provider: NonNullable<BrowserSettings["provider"]> = browser.provider ?? "profile";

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
					onChange={(next) => void patch({ provider: next })}
				/>
			</Row>

			{provider === "profile" && (
				<>
					<Row
						label={t("settings.general.browserHeadless")}
						description={t("settings.general.browserHeadlessDescription")}
					>
						<Switch checked={Boolean(browser.headless)} onCheckedChange={(headless) => void patch({ headless })} />
					</Row>
					<Row
						label={t("settings.general.browserExecutable")}
						description={t("settings.general.browserExecutableDescription")}
					>
						<SettingInput
							value={browser.executablePath}
							placeholder="/Applications/Google Chrome.app/..."
							onSave={(executablePath) => void patch({ executablePath })}
						/>
					</Row>
				</>
			)}

			{provider === "cdp" && (
				<Row
					label={t("settings.general.browserCdpEndpoint")}
					description={t("settings.general.browserCdpEndpointDescription")}
				>
					<SettingInput
						value={browser.cdpEndpoint}
						placeholder="http://127.0.0.1:9222"
						onSave={(cdpEndpoint) => void patch({ cdpEndpoint })}
					/>
				</Row>
			)}
		</Group>
	);
}
