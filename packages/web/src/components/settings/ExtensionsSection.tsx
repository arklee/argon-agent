import type { ExtensionInfo, ExtensionsStatus } from "@argon/shared";
import { RefreshCw } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { InstallPackage, PackageGroup, usePackages } from "@/components/settings/PackagesSection";
import { Choice, Group, Loading, Row, Segmented } from "@/components/settings/parts";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { getClient, useApp } from "@/stores/app";
import { useSettings } from "@/stores/settings";

/** These extensions share the OpenAI features policy; apply_patch keeps its own GPT model policy. */
const OPENAI_FEATURE_EXTENSIONS = ["builtin:codex-compact", "builtin:codex-web-run", "builtin:codex-imagegen"];
const OPENAI_EXTENSIONS = ["builtin:apply-patch", ...OPENAI_FEATURE_EXTENSIONS];

type Tab = "builtin" | "installed";

export function ExtensionsSection() {
	const { t } = useTranslation();
	const connection = useApp((s) => s.connection);
	const [tab, setTab] = useState<Tab>("builtin");
	const [status, setStatus] = useState<ExtensionsStatus>();
	const [error, setError] = useState<string>();
	const [changing, setChanging] = useState(false);
	const [revision, setRevision] = useState(0);
	const packages = usePackages();
	const busy = changing || packages.busy;

	// biome-ignore lint/correctness/useExhaustiveDependencies: Explicit refreshes must restart the request and cancel stale responses.
	useEffect(() => {
		if (connection?.status !== "connected") return;
		const client = getClient();
		let active = true;
		let sequence = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const refresh = async () => {
			const request = ++sequence;
			clearTimeout(timer);
			try {
				// Older backends ignore includeHidden; extensions they hid then simply stay out of the list.
				const next = await client.request("extensions.list", { includeHidden: true });
				if (!active || request !== sequence) return;
				setStatus(next);
				setError(undefined);
				if (next.pendingSessions.length) timer = setTimeout(() => void refresh(), 2000);
			} catch (error) {
				if (active && request === sequence) setError(String(error));
			}
		};
		void refresh();
		const unsubscribe = client.onGlobalEvent((event) => {
			if (event.type === "extensions_changed") void refresh();
		});
		return () => {
			active = false;
			clearTimeout(timer);
			unsubscribe();
		};
	}, [connection, revision]);

	// A finished install / uninstall changes which extensions exist.
	const operationDone = packages.status?.operation && packages.status.operation.state !== "running";
	const operationId = packages.status?.operation?.id;
	// biome-ignore lint/correctness/useExhaustiveDependencies: Re-read once per finished operation.
	useEffect(() => {
		if (operationDone) setRevision((r) => r + 1);
	}, [operationDone, operationId]);

	const change = async (action: () => Promise<unknown>) => {
		setChanging(true);
		try {
			await action();
		} catch (error) {
			toast.error(String(error));
		} finally {
			setChanging(false);
			setRevision((r) => r + 1);
		}
	};
	const argon = useSettings((s) => s.settings?.argon);
	const updateArgon = useSettings((s) => s.updateArgon);

	/** Argon's settings for its own built-in extensions, shown under the extension they configure. */
	const subSetting = (item: ExtensionInfo) =>
		argon && item.id === "builtin:apply-patch" ? (
			<SubSetting
				disabled={!item.enabled}
				label={t("settings.general.gptApplyPatch")}
				description={t("settings.general.gptApplyPatchDescription")}
			>
				<Switch
					checked={argon.gptApplyPatch}
					disabled={!item.enabled}
					aria-label={t("settings.general.gptApplyPatch")}
					onCheckedChange={(gptApplyPatch) => void updateArgon({ gptApplyPatch })}
				/>
			</SubSetting>
		) : null;

	/** Inside a package (`root`: where it is installed), show the file relative to it. */
	const row = (item: ExtensionInfo, root?: string) => (
		<div key={item.id} className="py-3">
			<div className="flex items-center gap-3">
				<div className="min-w-0 flex-1">
					<div className="text-sm">{item.name}</div>
					{!item.builtin && (
						<div className="truncate font-mono text-xs text-muted-foreground" title={item.path}>
							{relativeTo(item.path, root)}
						</div>
					)}
				</div>
				<Switch
					checked={item.enabled}
					disabled={busy}
					aria-label={t("settings.extensions.enable", { name: item.name })}
					onCheckedChange={(enabled) =>
						void change(() => getClient().request("extensions.setEnabled", { id: item.id, enabled }))
					}
				/>
			</div>
			{subSetting(item)}
		</div>
	);

	const items = status?.items ?? [];
	const builtins = items.filter((i) => i.builtin);
	const openai = builtins.filter((i) => OPENAI_EXTENSIONS.includes(i.id));
	const openaiFeaturesEnabled = openai.some((i) => i.enabled && OPENAI_FEATURE_EXTENSIONS.includes(i.id));
	const packageItems = packages.status?.items ?? [];
	const packageSources = new Set(packageItems.map((p) => p.source));
	const users = items.filter((i) => !i.builtin);
	const standalone = users.filter((i) => !i.package || !packageSources.has(i.package));
	const installedCount = packageItems.length + standalone.length;

	return (
		<div>
			<Segmented<Tab>
				ariaLabel={t("settings.extensions.title")}
				value={tab}
				onChange={setTab}
				options={[
					{ value: "builtin", label: t("settings.extensions.tabBuiltin") },
					{
						value: "installed",
						label: status
							? t("settings.extensions.tabInstalledCount", { count: installedCount })
							: t("settings.extensions.tabInstalled"),
					},
				]}
			/>
			<div className="mb-4 flex items-start gap-2">
				<p className="min-w-0 flex-1 text-xs text-muted-foreground">{t("settings.extensions.scope")}</p>
				<Button
					variant="outline"
					size="sm"
					disabled={busy}
					onClick={() => void change(() => getClient().request("extensions.reload", {}))}
				>
					<RefreshCw />
					{t("settings.extensions.reload")}
				</Button>
				<Button
					variant="ghost"
					size="sm"
					disabled={busy}
					onClick={() => {
						setRevision((r) => r + 1);
						packages.refresh();
					}}
				>
					{t("settings.extensions.refresh")}
				</Button>
			</div>
			{error && (
				<p role="alert" className="mb-4 text-sm text-destructive">
					{error}
				</p>
			)}
			{!!status?.pendingSessions.length && (
				<p role="status" className="mb-4 text-sm text-muted-foreground">
					{t("settings.extensions.pending", { count: status.pendingSessions.length })}
				</p>
			)}
			{!status && !error && <Loading />}
			{status && tab === "builtin" && (
				<>
					<Group>{builtins.filter((i) => !OPENAI_EXTENSIONS.includes(i.id)).map((i) => row(i))}</Group>
					{openai.length > 0 && (
						<Group title={t("settings.extensions.openai")}>
							{argon && (
								<Row
									label={t("settings.general.openaiFeatures")}
									description={
										openaiFeaturesEnabled
											? t("settings.general.openaiFeaturesDescription")
											: t("settings.extensions.openaiAllDisabled")
									}
								>
									<Choice
										value={argon.openaiFeatures}
										ariaLabel={t("settings.general.openaiFeatures")}
										disabled={!openaiFeaturesEnabled}
										options={[
											{ value: "off", label: t("settings.general.openaiFeaturesOff") },
											{ value: "on", label: t("settings.general.openaiFeaturesOn") },
											{ value: "openai", label: t("settings.general.openaiFeaturesAuto") },
										]}
										onChange={(openaiFeatures) => void updateArgon({ openaiFeatures })}
									/>
								</Row>
							)}
							{openai.map((i) => row(i))}
						</Group>
					)}
					<p className="text-xs text-muted-foreground">{t("settings.extensions.protected")}</p>
				</>
			)}
			{status && tab === "installed" && (
				<>
					{packages.supported && <InstallPackage packages={packages} />}
					{status.warnings.map((warning) => (
						<p key={warning} className="mb-2 text-xs text-destructive">
							{warning}
						</p>
					))}
					{packageItems.length > 0 && (
						<section className="mb-6">
							<h3 className="mb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
								{t("settings.extensions.packages")}
							</h3>
							{packageItems.map((item) => (
								<PackageGroup key={item.source} item={item} packages={packages} disabled={busy}>
									{users.filter((i) => i.package === item.source).map((i) => row(i, item.path))}
								</PackageGroup>
							))}
						</section>
					)}
					{standalone.length > 0 && (
						<Group title={t("settings.extensions.standalone")}>{standalone.map((i) => row(i))}</Group>
					)}
					{installedCount === 0 && (
						<p className="py-6 text-center text-sm text-muted-foreground">{t("settings.extensions.empty")}</p>
					)}
					{standalone.length > 0 && (
						<p className="text-xs text-muted-foreground">{t("settings.extensions.standaloneDescription")}</p>
					)}
				</>
			)}
		</div>
	);
}

/** An extension's path inside its package, when the backend reports where the package lives. */
function relativeTo(path: string, root: string | undefined): string {
	if (root && path.startsWith(root)) return path.slice(root.length).replace(/^[\\/]/, "") || path;
	return path;
}

/** A setting of the extension above it; dimmed, with a note, while that extension is off. */
function SubSetting({
	label,
	description,
	disabled,
	children,
}: {
	label: string;
	description: string;
	disabled: boolean;
	children: ReactNode;
}) {
	const { t } = useTranslation();
	return (
		<div className="mt-3 flex items-center justify-between gap-6 rounded-md bg-muted/60 px-3 py-2.5">
			<div className={cn("min-w-0", disabled && "opacity-60")}>
				<div className="text-sm">{label}</div>
				<div className="mt-0.5 text-xs text-muted-foreground">
					{disabled ? t("settings.extensions.settingDisabled") : description}
				</div>
			</div>
			<div className="flex shrink-0 items-center">{children}</div>
		</div>
	);
}
