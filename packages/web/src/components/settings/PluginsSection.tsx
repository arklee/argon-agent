import type { BunSource, PluginDetail, PluginMarketItem, PluginsStatus, PluginUpdateInfo } from "@argon/shared";
import { CheckCircle2, Download, ExternalLink, Loader2, RefreshCw, Search, TriangleAlert, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { DownloadProgress, Group, Loading, MirrorPicker, Row } from "@/components/settings/parts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { pluginSearchState } from "@/lib/plugin-update";
import { useSettings } from "@/stores/settings";

/** Bun download source: a preset or a custom HTTPS base URL (validated by the backend). */
function BunMirrorPicker({
	status,
	value,
	onChange,
}: {
	status: PluginsStatus;
	value: string;
	onChange: (value: string) => void;
}) {
	const { t } = useTranslation();
	return (
		<MirrorPicker
			label={t("settings.plugins.mirror")}
			description={t("settings.plugins.mirrorDescription")}
			presets={[
				{ id: "github", label: t("settings.plugins.mirrorGithub") },
				{ id: "npmmirror", label: t("settings.plugins.mirrorNpmmirror") },
				{ id: "npmmirror-cdn", label: t("settings.plugins.mirrorNpmmirrorCdn") },
			]}
			env={status.bunMirrorEnv === undefined ? undefined : { name: "ARGON_BUN_MIRROR", value: status.bunMirrorEnv }}
			placeholder="https://mirror.example.com/bun"
			value={value}
			onChange={onChange}
		/>
	);
}

/** Installed Bun (when one was found) or magpie's pinned download. */
function SourcePicker({
	status,
	value,
	onChange,
}: {
	status: PluginsStatus;
	value: BunSource;
	onChange: (value: BunSource) => void;
}) {
	const { t } = useTranslation();
	const system = status.systemBun;
	let description: string;
	if (value === "system" && system) description = system.path;
	else if (system && !system.compatible)
		description = t("settings.plugins.sourceIncompatible", {
			version: system.version,
			path: system.path,
			min: status.minSystemBunVersion,
		});
	else description = t("settings.plugins.sourceManagedDescription");
	return (
		<Row label={t("settings.plugins.source")} description={<span className="break-all">{description}</span>}>
			<Select value={value} onValueChange={(next) => onChange(next as BunSource)}>
				<SelectTrigger size="sm" className="w-52" aria-label={t("settings.plugins.source")}>
					<SelectValue />
				</SelectTrigger>
				<SelectContent position="popper" align="end">
					{system && (
						<SelectItem value="system" disabled={!system.compatible}>
							{t("settings.plugins.sourceSystem", { version: system.version })}
						</SelectItem>
					)}
					<SelectItem value="managed">{t("settings.plugins.sourceManaged", { version: status.bunVersion })}</SelectItem>
				</SelectContent>
			</Select>
		</Row>
	);
}

function initialSource(status: PluginsStatus): BunSource {
	if (status.enabled) return status.bunSource;
	// Keep a Bun magpie already downloaded; otherwise prefer the one the user has.
	if (status.bunSource === "managed" && status.runtime.state === "ready") return "managed";
	return status.systemBun?.compatible ? "system" : "managed";
}

/**
 * The on/off switch for community plugins. The plugin host needs Bun on the backend machine: an
 * installed one (when compatible) or magpie's pinned download, prepared when plugins are turned on;
 * progress and failures arrive as `plugins_status` events. Never switches source on its own.
 */
function RuntimeGroup({ status }: { status: PluginsStatus }) {
	const { t } = useTranslation();
	const enablePlugins = useSettings((s) => s.enablePlugins);
	const disablePlugins = useSettings((s) => s.disablePlugins);
	const [mirror, setMirror] = useState(status.bunMirror);
	const [source, setSource] = useState<BunSource>(() => initialSource(status));
	const [busy, setBusy] = useState(false);
	const { runtime, enabled } = status;
	const pinned = status.bunPathEnv !== undefined;
	const preparing = runtime.state === "preparing";
	const failed = runtime.state === "failed";
	const choosing = !pinned && !preparing && (!enabled || failed);
	// The managed Bun may still need downloading (runtime describes the saved source, not the picked one).
	const download = source === "managed" && !(status.bunSource === "managed" && runtime.state === "ready");
	const mirrorOk = status.bunMirrorEnv !== undefined || mirror.trim() !== "";
	const canEnable = pinned || (source === "system" ? status.systemBun?.compatible === true : !download || mirrorOk);
	const act = async (action: () => Promise<void>) => {
		setBusy(true);
		await action();
		setBusy(false);
	};
	const enable = () =>
		act(() =>
			enablePlugins(
				pinned
					? {}
					: {
							bunSource: source,
							bunMirror: source === "managed" && status.bunMirrorEnv === undefined ? mirror.trim() : undefined,
						},
			),
		);

	const version = status.bunVersion;
	let description: string;
	if (pinned && !failed) {
		description = enabled
			? t("settings.plugins.statusPinned", { path: status.bunPathEnv ?? "" })
			: t("settings.plugins.statusOff");
	} else if (preparing) description = t("settings.plugins.statusPreparing", { version });
	else if (failed)
		description =
			status.bunSource === "system"
				? t("settings.plugins.statusSystemFailed")
				: t("settings.plugins.statusFailed", { version });
	else if (!enabled)
		description =
			source === "system"
				? t("settings.plugins.statusOffSystem")
				: download
					? t("settings.plugins.statusOffDownload", { version })
					: t("settings.plugins.statusOff");
	else if (status.bunSource === "system")
		description = t("settings.plugins.statusReadySystem", { version: status.systemBun?.version ?? "" });
	else description = t("settings.plugins.statusReady", { version });

	return (
		<Group title={t("settings.plugins.runtime")}>
			<Row label={t("settings.plugins.enabledLabel")} description={description}>
				{enabled ? (
					<Button variant="outline" size="xs" disabled={busy} onClick={() => void act(disablePlugins)}>
						{t("settings.plugins.disable")}
					</Button>
				) : (
					<Button size="xs" disabled={busy || preparing || !canEnable} onClick={() => void enable()}>
						{busy && <Loader2 className="animate-spin" />}
						{t("settings.plugins.enable")}
					</Button>
				)}
			</Row>
			{preparing && <DownloadProgress received={runtime.received} total={runtime.total} />}
			{failed && runtime.error && (
				<pre className="my-3 rounded-md bg-destructive/10 p-2 font-mono text-xs break-all whitespace-pre-wrap text-destructive">
					{runtime.error}
				</pre>
			)}
			{choosing && (status.systemBun || source === "system") && (
				<SourcePicker status={status} value={source} onChange={setSource} />
			)}
			{choosing && download && <BunMirrorPicker status={status} value={mirror} onChange={setMirror} />}
			{enabled && failed && (
				<div className="flex justify-end py-3">
					<Button size="xs" disabled={busy || !canEnable} onClick={() => void enable()}>
						{busy && <Loader2 className="animate-spin" />}
						{t("settings.plugins.retry")}
					</Button>
				</div>
			)}
		</Group>
	);
}

const ICON_PALETTE: Record<string, { bg: string; fg: string; label: string }> = {
	"workbuddy-color": { bg: "#10b981", fg: "#ffffff", label: "WB" },
	zcode: { bg: "#18181b", fg: "#ffffff", label: "Z" },
	qoder: { bg: "#3f3f46", fg: "#ffffff", label: "Q" },
	opencode: { bg: "#27272a", fg: "#ffffff", label: "OC" },
	"kiro-color": { bg: "#7c3aed", fg: "#ffffff", label: "K" },
	xai: { bg: "#18181b", fg: "#ffffff", label: "X" },
	cursor: { bg: "#27272a", fg: "#ffffff", label: "C" },
	devin: { bg: "#0284c7", fg: "#ffffff", label: "D" },
	zed: { bg: "#2563eb", fg: "#ffffff", label: "Z" },
	factory: { bg: "#ea580c", fg: "#ffffff", label: "F" },
	commandcode: { bg: "#0f766e", fg: "#ffffff", label: "CC" },
	mimocode: { bg: "#f97316", fg: "#ffffff", label: "Mi" },
};

const FALLBACK_COLORS = ["#2563eb", "#7c3aed", "#059669", "#d97706", "#dc2626", "#0891b2", "#4f46e5"];

function splitSpec(spec: string): { name: string; version: string } {
	const idx = spec.lastIndexOf("@");
	if (idx > 0) return { name: spec.slice(0, idx), version: spec.slice(idx + 1) };
	return { name: spec, version: "" };
}

function shortName(spec: string): string {
	return spec.replace(/^@magpie-community\/opencode-/, "").replace(/-auth(?:@.*)?$/, "");
}

function formatCompactCount(n?: number): string {
	if (!n || n <= 0) return "";
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
	if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
	return String(n);
}

function formatDate(iso?: string, isZh = false): string {
	if (!iso) return "—";
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "—";
	if (isZh) return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
	return d.toLocaleDateString();
}

function hashColor(key: string): string {
	let sum = 0;
	for (let i = 0; i < key.length; i++) sum = (sum * 31 + key.charCodeAt(i)) >>> 0;
	return FALLBACK_COLORS[sum % FALLBACK_COLORS.length] ?? "#2563eb";
}

function pickSummary(item: Pick<PluginMarketItem, "summaryZh" | "summaryEn" | "description">, isZh: boolean): string {
	if (isZh) return item.summaryZh || item.summaryEn || item.description || "";
	return item.summaryEn || item.summaryZh || item.description || "";
}

function PluginIcon({
	icon,
	iconUrl,
	displayName,
	size = 36,
}: {
	icon?: string;
	iconUrl?: string;
	displayName?: string;
	size?: number;
}) {
	const [failed, setFailed] = useState(false);
	const sizeStyle = { width: `${size}px`, height: `${size}px` };

	if (iconUrl && !failed) {
		return (
			<div
				style={sizeStyle}
				className="flex shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-muted"
			>
				<img src={iconUrl} alt={displayName ?? ""} onError={() => setFailed(true)} className="size-full object-cover" />
			</div>
		);
	}

	const preset = icon ? ICON_PALETTE[icon] : undefined;
	const bg = preset?.bg ?? hashColor(displayName ?? icon ?? "plugin");
	const fg = preset?.fg ?? "#ffffff";
	const label = preset?.label ?? (displayName ?? "?").trim().slice(0, 2).toUpperCase();

	return (
		<div
			style={{ ...sizeStyle, backgroundColor: bg, color: fg }}
			className="flex shrink-0 items-center justify-center rounded-lg border border-border/60 font-bold tracking-tight select-none"
		>
			<span className={size >= 44 ? "text-sm" : "text-xs"}>{label}</span>
		</div>
	);
}

/**
 * Install / remove with a second click to confirm: plugins run on the backend machine with the
 * backend user's privileges, so `plugins.change` requires the user to have confirmed.
 */
function ChangeButton({
	action,
	spec,
	onDone,
}: {
	action: "install" | "update" | "remove";
	spec: string;
	onDone?: () => void;
}) {
	const { t } = useTranslation();
	const changePlugin = useSettings((s) => s.changePlugin);
	const [state, setState] = useState<"idle" | "confirm" | "busy">("idle");
	const label = t(`settings.plugins.${action}`);
	if (state === "confirm") {
		return (
			<div className="flex items-center gap-1.5">
				<Button
					variant="ghost"
					size="xs"
					onClick={(e) => {
						e.stopPropagation();
						setState("idle");
					}}
				>
					{t("common.cancel")}
				</Button>
				<Button
					variant={action === "remove" ? "destructive" : "default"}
					size="xs"
					onClick={async (e) => {
						e.stopPropagation();
						setState("busy");
						const ok = await changePlugin(action === "update" ? "install" : action, spec);
						setState("idle");
						if (ok) onDone?.();
					}}
				>
					{action === "update"
						? t("settings.plugins.confirmUpdate")
						: action === "install"
							? t("settings.plugins.confirmInstall")
							: t("settings.plugins.confirmRemove")}
				</Button>
			</div>
		);
	}
	return (
		<Button
			variant={action === "update" ? "default" : "outline"}
			size="xs"
			disabled={state === "busy"}
			onClick={(e) => {
				e.stopPropagation();
				setState("confirm");
			}}
		>
			{state === "busy" && <Loader2 className="animate-spin" />}
			{label}
		</Button>
	);
}

function PluginDetailModal({
	item,
	detail,
	loading,
	installedSpec,
	managed,
	latestVersion,
	isZh,
	onClose,
	onChanged,
}: {
	item: PluginMarketItem;
	detail?: PluginDetail;
	loading: boolean;
	installedSpec?: string;
	managed: boolean;
	latestVersion: string;
	isZh: boolean;
	onClose: () => void;
	onChanged: () => void;
}) {
	const { t } = useTranslation();
	const merged: PluginDetail = detail ? { ...item, ...detail } : item;
	const installedVersion = installedSpec ? splitSpec(installedSpec).version : "";
	const hasUpdate = Boolean(installedSpec && latestVersion && installedVersion && latestVersion !== installedVersion);
	const summary = pickSummary(merged, isZh);
	const weekly = formatCompactCount(merged.weekly);
	const npmUrl = `https://www.npmjs.com/package/${encodeURIComponent(merged.name)}`;
	const sourceUrl = merged.repository || merged.homepage;

	return (
		<div
			className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4"
			onClick={(e) => {
				if (e.target === e.currentTarget) onClose();
			}}
			onKeyDown={(e) => {
				if (e.key === "Escape") onClose();
			}}
			role="dialog"
			aria-modal="true"
		>
			<div className="flex max-h-[82vh] w-full max-w-xl flex-col gap-4 overflow-y-auto rounded-xl border bg-background p-5 shadow-xl">
				<div className="flex items-start justify-between gap-3">
					<div className="flex min-w-0 items-center gap-3">
						<PluginIcon icon={merged.icon} iconUrl={merged.iconUrl} displayName={merged.displayName} size={46} />
						<div className="min-w-0">
							<div className="truncate text-base font-semibold">{merged.displayName ?? shortName(merged.name)}</div>
							<div className="truncate text-xs text-muted-foreground">
								{merged.community ? `${t("settings.plugins.communityBadge")} · ` : ""}
								<span className="font-mono">{merged.name}</span>
							</div>
						</div>
					</div>
					<div className="flex shrink-0 items-center gap-1.5">
						{hasUpdate && managed && (
							<ChangeButton action="update" spec={`${merged.name}@${latestVersion}`} onDone={onChanged} />
						)}
						{installedSpec ? (
							managed ? (
								<ChangeButton action="remove" spec={installedSpec} onDone={onChanged} />
							) : (
								<Badge variant="secondary">{t("settings.plugins.manual")}</Badge>
							)
						) : (
							<ChangeButton
								action="install"
								spec={latestVersion ? `${merged.name}@${latestVersion}` : merged.name}
								onDone={onChanged}
							/>
						)}
						<Button variant="ghost" size="icon-xs" onClick={onClose} aria-label={t("common.close")}>
							<X className="size-4" />
						</Button>
					</div>
				</div>

				{summary && <p className="text-sm leading-relaxed text-foreground/90">{summary}</p>}

				<div className="grid grid-cols-2 gap-3 rounded-lg border bg-muted/40 p-3 sm:grid-cols-4">
					<div>
						<div className="text-[11px] text-muted-foreground">{t("settings.plugins.detailVersion")}</div>
						<div className="mt-0.5 text-xs font-medium">
							{hasUpdate
								? `v${installedVersion} → v${latestVersion}`
								: latestVersion
									? `v${latestVersion}`
									: installedVersion
										? `v${installedVersion}`
										: "—"}
						</div>
					</div>
					<div>
						<div className="text-[11px] text-muted-foreground">{t("settings.plugins.detailWeekly")}</div>
						<div className="mt-0.5 text-xs font-medium">
							{weekly ? t("settings.plugins.weeklyDownloads", { value: weekly }) : "—"}
						</div>
					</div>
					<div>
						<div className="text-[11px] text-muted-foreground">{t("settings.plugins.detailLicense")}</div>
						<div className="mt-0.5 text-xs font-medium">{merged.license || "—"}</div>
					</div>
					<div>
						<div className="text-[11px] text-muted-foreground">{t("settings.plugins.detailUpdated")}</div>
						<div className="mt-0.5 text-xs font-medium">{formatDate(merged.modified, isZh)}</div>
					</div>
					{merged.providers && merged.providers.length > 0 && (
						<div className="col-span-2 border-t pt-2 sm:col-span-4">
							<div className="text-[11px] text-muted-foreground">{t("settings.plugins.detailProviders")}</div>
							<div className="mt-0.5 font-mono text-xs">{merged.providers.join(", ")}</div>
						</div>
					)}
				</div>

				<div className="flex flex-wrap gap-2">
					<a
						href={npmUrl}
						target="_blank"
						rel="noreferrer"
						className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
					>
						npm
						<ExternalLink className="size-3" />
					</a>
					{sourceUrl && (
						<a
							href={sourceUrl}
							target="_blank"
							rel="noreferrer"
							className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
						>
							{t("settings.plugins.detailSource")}
							<ExternalLink className="size-3" />
						</a>
					)}
				</div>

				{loading ? (
					<div className="flex items-center gap-2 text-xs text-muted-foreground">
						<Loader2 className="size-3.5 animate-spin" />
						{t("settings.plugins.detailLoading")}
					</div>
				) : (
					merged.readme && (
						<div className="border-t pt-3">
							<div className="mb-1.5 text-xs font-medium text-muted-foreground">
								{t("settings.plugins.detailReadme")}
							</div>
							<pre className="max-h-52 overflow-y-auto font-sans text-xs leading-relaxed break-words whitespace-pre-wrap text-foreground/80">
								{merged.readme}
							</pre>
						</div>
					)
				)}
			</div>
		</div>
	);
}

export function PluginsSection() {
	const { t, i18n } = useTranslation();
	const isZh = i18n.language.toLowerCase().startsWith("zh");
	const plugins = useSettings((s) => s.plugins);
	const searchPlugins = useSettings((s) => s.searchPlugins);
	const getPluginDetail = useSettings((s) => s.getPluginDetail);
	const checkPluginUpdates = useSettings((s) => s.checkPluginUpdates);

	const [query, setQuery] = useState("");
	const [catalog, setCatalog] = useState<PluginMarketItem[]>([]);
	const [loadingCatalog, setLoadingCatalog] = useState(false);
	const [updatesByPkg, setUpdatesByPkg] = useState<Record<string, PluginUpdateInfo>>({});
	const [checkingUpdates, setCheckingUpdates] = useState(false);
	const [selected, setSelected] = useState<PluginMarketItem | null>(null);
	const [detail, setDetail] = useState<PluginDetail | undefined>(undefined);
	const [loadingDetail, setLoadingDetail] = useState(false);

	const ready = Boolean(plugins?.available && plugins.status?.enabled && plugins.status.runtime.state === "ready");
	const installedList = plugins?.plugins ?? [];

	const loadCatalog = useCallback(
		async (q: string) => {
			setLoadingCatalog(true);
			const items = await searchPlugins(q);
			setCatalog(items);
			setLoadingCatalog(false);
		},
		[searchPlugins],
	);

	useEffect(() => {
		if (!ready) return;
		const timer = setTimeout(
			() => {
				void loadCatalog(query.trim());
			},
			query.trim() ? 300 : 0,
		);
		return () => clearTimeout(timer);
	}, [ready, query, loadCatalog]);

	const runCheckUpdates = useCallback(
		async (silent: boolean) => {
			setCheckingUpdates(true);
			const res = await checkPluginUpdates();
			setCheckingUpdates(false);
			if (!res) return;
			const next: Record<string, PluginUpdateInfo> = {};
			let count = 0;
			for (const u of res.updates) {
				next[u.name] = u;
				if (u.hasUpdate) count++;
			}
			setUpdatesByPkg(next);
			if (!silent) {
				toast.success(count > 0 ? t("settings.plugins.updatesFound", { count }) : t("settings.plugins.upToDate"));
			}
		},
		[checkPluginUpdates, t],
	);

	useEffect(() => {
		if (!ready || installedList.length === 0) return;
		void runCheckUpdates(true);
	}, [ready, installedList.length, runCheckUpdates]);

	const catalogMap = useMemo(() => {
		const m = new Map<string, PluginMarketItem>();
		for (const item of catalog) m.set(item.name, item);
		return m;
	}, [catalog]);

	const installedMap = useMemo(() => {
		const m = new Map<string, { spec: string; managed: boolean }>();
		for (const p of installedList) m.set(splitSpec(p.spec).name, p);
		return m;
	}, [installedList]);

	const openDetail = useCallback(
		(item: PluginMarketItem) => {
			setSelected(item);
			setDetail(undefined);
			setLoadingDetail(true);
			void getPluginDetail(item.name).then((res) => {
				setDetail(res);
				setLoadingDetail(false);
			});
		},
		[getPluginDetail],
	);

	if (!plugins) return <Loading />;
	if (!plugins.available) {
		return <p className="py-8 text-center text-sm text-muted-foreground">{t("settings.plugins.unavailable")}</p>;
	}

	const { status } = plugins;
	const warning = (
		<div className="mb-6 flex gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-300">
			<TriangleAlert className="size-4 shrink-0" />
			<p>{t("settings.plugins.warning")}</p>
		</div>
	);
	// Plugins are managed only once they are on and Bun is ready (`plugins.change` requires both).
	if (status && !(status.enabled && status.runtime.state === "ready")) {
		return (
			<>
				{warning}
				<RuntimeGroup status={status} />
			</>
		);
	}

	return (
		<>
			{warning}
			{status && <RuntimeGroup status={status} />}

			{plugins.errors.length > 0 && (
				<pre className="mb-4 rounded-md bg-destructive/10 p-2 font-mono text-xs break-all whitespace-pre-wrap text-destructive">
					{plugins.errors.join("\n")}
				</pre>
			)}

			<Group title={t("settings.plugins.installed")}>
				{installedList.length > 0 && (
					<div className="flex justify-end py-2">
						<Button size="xs" variant="outline" disabled={checkingUpdates} onClick={() => void runCheckUpdates(false)}>
							<RefreshCw className={`size-3 ${checkingUpdates ? "animate-spin" : ""}`} />
							{checkingUpdates ? t("settings.plugins.checkingUpdates") : t("settings.plugins.checkUpdates")}
						</Button>
					</div>
				)}
				{installedList.length === 0 ? (
					<p className="py-4 text-sm text-muted-foreground">{t("settings.plugins.noInstalled")}</p>
				) : (
					installedList.map((plugin) => {
						const { name: pkgName, version: curVersion } = splitSpec(plugin.spec);
						const meta = catalogMap.get(pkgName);
						const update = updatesByPkg[pkgName];
						const latestVersion = update?.latestVersion || meta?.version || "";
						const hasUpdate = Boolean(latestVersion && curVersion && latestVersion !== curVersion);
						const displayName = meta?.displayName ?? shortName(pkgName);
						const summary = meta ? pickSummary(meta, isZh) : pkgName;
						const detailItem: PluginMarketItem = meta ?? {
							name: pkgName,
							version: curVersion,
							displayName,
							community: pkgName.startsWith("@magpie-community/"),
						};

						return (
							<div key={plugin.spec} className="flex items-center gap-3 py-2.5 transition-colors hover:bg-muted/30">
								<button
									type="button"
									className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left"
									onClick={() => openDetail(detailItem)}
								>
									<PluginIcon icon={meta?.icon} iconUrl={meta?.iconUrl} displayName={displayName} size={34} />
									<div className="min-w-0 flex-1">
										<div className="flex flex-wrap items-center gap-1.5">
											<span className="truncate text-sm font-medium">{displayName}</span>
											{curVersion && (
												<Badge variant="secondary" className="text-[10px]">
													v{curVersion}
												</Badge>
											)}
											{hasUpdate && (
												<Badge variant="default" className="text-[10px]">
													{t("settings.plugins.updateAvailable", { version: latestVersion })}
												</Badge>
											)}
										</div>
										<div className="truncate text-xs text-muted-foreground" title={summary}>
											{summary}
										</div>
									</div>
								</button>
								<div className="flex shrink-0 items-center gap-1.5">
									{hasUpdate && plugin.managed && (
										<ChangeButton
											action="update"
											spec={`${pkgName}@${latestVersion}`}
											onDone={() => {
												setUpdatesByPkg((prev) => {
													const next = { ...prev };
													delete next[pkgName];
													return next;
												});
											}}
										/>
									)}
									{plugin.managed ? (
										<ChangeButton action="remove" spec={plugin.spec} />
									) : (
										<Badge variant="secondary" title={t("settings.plugins.manualDescription")}>
											{t("settings.plugins.manual")}
										</Badge>
									)}
								</div>
							</div>
						);
					})
				)}
			</Group>

			<Group title={t("settings.plugins.find")}>
				<form
					className="flex gap-2 py-3"
					onSubmit={(e) => {
						e.preventDefault();
						void loadCatalog(query.trim());
					}}
				>
					<div className="relative flex-1">
						<Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
						<Input
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter" && e.nativeEvent.isComposing) e.preventDefault();
							}}
							placeholder={t("settings.plugins.searchPlaceholder")}
							className="h-8 pl-8"
						/>
					</div>
					<Button type="submit" size="sm" variant="outline" disabled={loadingCatalog}>
						{loadingCatalog && <Loader2 className="animate-spin" />}
						{t("settings.plugins.search")}
					</Button>
				</form>

				{loadingCatalog && catalog.length === 0 ? (
					<div className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
						<Loader2 className="size-4 animate-spin" />
						{t("settings.plugins.loadingCatalog")}
					</div>
				) : catalog.length === 0 ? (
					<p className="pb-3 text-sm text-muted-foreground">{t("settings.plugins.noResults")}</p>
				) : (
					<div className="grid grid-cols-1 gap-3 pb-3 sm:grid-cols-2">
						{catalog.map((result) => {
							const latestVersion = updatesByPkg[result.name]?.latestVersion || result.version;
							const action = pluginSearchState(installedList, result.name, latestVersion);
							const summary = pickSummary(result, isZh) || result.name;
							const weekly = formatCompactCount(result.weekly);

							return (
								<div
									key={result.name}
									className="flex flex-col justify-between gap-2.5 rounded-xl border bg-card/50 p-3 transition-colors hover:border-foreground/30"
								>
									<div className="flex items-start justify-between gap-2">
										<button
											type="button"
											onClick={() => openDetail(result)}
											className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
										>
											<PluginIcon
												icon={result.icon}
												iconUrl={result.iconUrl}
												displayName={result.displayName}
												size={36}
											/>
											<div className="min-w-0">
												<div className="truncate text-sm font-semibold">
													{result.displayName ?? shortName(result.name)}
												</div>
												{result.community && (
													<div className="flex items-center gap-1 text-[11px] font-medium text-emerald-500">
														<CheckCircle2 className="size-3 shrink-0" />
														<span>{t("settings.plugins.communityBadge")}</span>
													</div>
												)}
											</div>
										</button>
										<div className="shrink-0">
											{action === "installed" ? (
												<Badge variant="secondary">{t("settings.plugins.installed")}</Badge>
											) : (
												<ChangeButton
													key={`${action}:${latestVersion}`}
													action={action}
													spec={latestVersion ? `${result.name}@${latestVersion}` : result.name}
												/>
											)}
										</div>
									</div>

									<button
										type="button"
										onClick={() => openDetail(result)}
										className="line-clamp-2 cursor-pointer text-left text-xs leading-relaxed text-muted-foreground"
										title={summary}
									>
										{summary}
									</button>

									<div className="flex flex-wrap items-center gap-2.5 text-[11px] text-muted-foreground">
										<span>{t("settings.plugins.providerKind")}</span>
										{weekly && (
											<span className="inline-flex items-center gap-0.5">
												<Download className="size-3" />
												{t("settings.plugins.weeklyDownloads", { value: weekly })}
											</span>
										)}
										{latestVersion && <span>v{latestVersion}</span>}
									</div>
								</div>
							);
						})}
					</div>
				)}
			</Group>

			{selected && (
				<PluginDetailModal
					item={selected}
					detail={detail}
					loading={loadingDetail}
					installedSpec={installedMap.get(selected.name)?.spec}
					managed={installedMap.get(selected.name)?.managed ?? true}
					latestVersion={updatesByPkg[selected.name]?.latestVersion || detail?.version || selected.version}
					isZh={isZh}
					onClose={() => {
						setSelected(null);
						setDetail(undefined);
					}}
					onChanged={() => {
						setUpdatesByPkg((prev) => {
							const next = { ...prev };
							delete next[selected.name];
							return next;
						});
					}}
				/>
			)}
		</>
	);
}
