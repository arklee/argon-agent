import type { AuthFlow, AuthPromptInfo, ProviderCheckinResult, ProviderInfo, ProviderUsageWindow } from "@argon/shared";
import {
	Braces,
	CalendarCheck,
	Check,
	ChevronDown,
	ChevronUp,
	Copy,
	ExternalLink,
	KeyRound,
	Loader2,
	MoreHorizontal,
	Plus,
	RefreshCw,
	Search,
	X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { AuthJsonEditor, ModelsJsonEditor } from "@/components/settings/ModelsJsonEditor";
import { ProviderEditor } from "@/components/settings/ProviderEditor";
import { Group, Loading, Row } from "@/components/settings/parts";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { t } from "@/i18n";
import { cn } from "@/lib/utils";
import { getClient, useApp } from "@/stores/app";
import { useRemoteEnvironmentName } from "@/stores/desktop";
import { latestFlow, useSettings } from "@/stores/settings";

interface RowActions {
	edit(provider: ProviderInfo): void;
	remove(provider: ProviderInfo): void;
}

export function AccountsSection() {
	const { t } = useTranslation();
	const providers = useSettings((s) => s.providers);
	const argon = useSettings((s) => s.settings?.argon);
	const updateArgon = useSettings((s) => s.updateArgon);
	const supportsAutoCheckin = useApp(
		(s) => s.connection?.status === "connected" && s.connection.capabilities.includes("providers.autoCheckin"),
	);
	const [query, setQuery] = useState("");
	// `provider: undefined`: adding a new one. The key remounts the form for each opening.
	const [editing, setEditing] = useState<{ provider?: ProviderInfo; key: number }>();
	const [jsonEditor, setJsonEditor] = useState<"models" | "auth">();
	const [removing, setRemoving] = useState<ProviderInfo>();
	const actions: RowActions = {
		edit: (provider) => setEditing({ provider, key: Date.now() }),
		remove: setRemoving,
	};
	const filtered = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!providers) return undefined;
		return q ? providers.filter((p) => p.name.toLowerCase().includes(q) || p.id.toLowerCase().includes(q)) : providers;
	}, [providers, query]);
	if (!filtered) return <Loading />;
	const connected = filtered.filter((p) => p.auth.configured);
	const others = filtered.filter((p) => !p.auth.configured);
	const showAutoCheckin =
		supportsAutoCheckin && (providers?.some((p) => p.accountFeatures?.checkin) || Boolean(argon?.autoCheckin));

	return (
		<>
			<div className="mb-4 flex gap-2">
				<div className="relative flex-1">
					<Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
					<Input
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("settings.accounts.search")}
						className="h-8 pl-8"
					/>
				</div>
				<Button variant="outline" size="sm" onClick={() => setEditing({ key: Date.now() })}>
					<Plus />
					{t("settings.accounts.addProvider")}
				</Button>
				<Button
					variant="ghost"
					size="sm"
					onClick={() => setJsonEditor("models")}
					title={t("settings.accounts.editJsonHint")}
				>
					<Braces />
					models.json
				</Button>
				<Button
					variant="ghost"
					size="sm"
					onClick={() => setJsonEditor("auth")}
					title={t("settings.accounts.editAuthJsonHint")}
				>
					<KeyRound />
					auth.json
				</Button>
			</div>
			{showAutoCheckin && (
				<Group>
					<Row
						label={t("settings.accounts.account.autoCheckin")}
						description={t("settings.accounts.account.autoCheckinDesc")}
					>
						<Switch
							checked={Boolean(argon?.autoCheckin)}
							onCheckedChange={(checked) => void updateArgon({ autoCheckin: checked })}
						/>
					</Row>
				</Group>
			)}
			{connected.length > 0 && (
				<Group title={t("settings.accounts.connected")}>
					{connected.map((p) => (
						<ProviderRow key={p.id} provider={p} actions={actions} />
					))}
				</Group>
			)}
			{others.length > 0 && (
				<Group title={connected.length > 0 ? t("settings.accounts.otherProviders") : t("settings.accounts.providers")}>
					{others.map((p) => (
						<ProviderRow key={p.id} provider={p} actions={actions} />
					))}
				</Group>
			)}
			{filtered.length === 0 && (
				<p className="py-8 text-center text-sm text-muted-foreground">{t("settings.accounts.noMatch", { query })}</p>
			)}
			{editing && (
				<ProviderEditor
					key={editing.key}
					provider={editing.provider}
					open
					onOpenChange={(open) => !open && setEditing(undefined)}
					onEditJson={() => {
						setEditing(undefined);
						setJsonEditor("models");
					}}
				/>
			)}
			<ModelsJsonEditor open={jsonEditor === "models"} onOpenChange={(open) => !open && setJsonEditor(undefined)} />
			<AuthJsonEditor open={jsonEditor === "auth"} onOpenChange={(open) => !open && setJsonEditor(undefined)} />
			<RemoveDialog provider={removing} onClose={() => setRemoving(undefined)} />
		</>
	);
}

function statusText(provider: ProviderInfo): string {
	if (!provider.auth.configured)
		return provider.origin === "custom" ? t("settings.accounts.noKeyCustom") : t("settings.accounts.notConnected");
	if (provider.stored === "oauth") return t("settings.accounts.signedIn");
	if (provider.stored === "api_key") return t("settings.accounts.keySaved");
	if (provider.config?.apiKey) return t("settings.accounts.keyInModelsJson");
	return provider.auth.label
		? t("settings.accounts.from", { name: provider.auth.label })
		: t("settings.accounts.environment");
}

function RemoveDialog({ provider, onClose }: { provider: ProviderInfo | undefined; onClose(): void }) {
	const { t } = useTranslation();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string>();
	const custom = provider?.origin === "custom";
	return (
		<Dialog
			open={provider !== undefined}
			onOpenChange={(open) => {
				if (!open) {
					setError(undefined);
					onClose();
				}
			}}
		>
			<DialogContent className="sm:max-w-md">
				<DialogTitle>
					{custom
						? t("settings.accounts.confirmDelete", { name: provider?.name ?? "" })
						: t("settings.accounts.confirmReset", { name: provider?.name ?? "" })}
				</DialogTitle>
				<DialogDescription>
					{custom ? t("settings.accounts.confirmDeleteBody") : t("settings.accounts.confirmResetBody")}
				</DialogDescription>
				{error && <p className="text-xs whitespace-pre-wrap text-destructive">{error}</p>}
				<DialogFooter>
					<Button variant="ghost" onClick={onClose}>
						{t("common.cancel")}
					</Button>
					<Button
						variant="destructive"
						disabled={busy}
						onClick={async () => {
							if (!provider) return;
							setBusy(true);
							try {
								await getClient().request("providers.remove", { id: provider.id });
								onClose();
							} catch (e) {
								setError(e instanceof Error ? e.message : String(e));
							} finally {
								setBusy(false);
							}
						}}
					>
						{busy && <Loader2 className="animate-spin" />}
						{custom ? t("settings.accounts.deleteProvider") : t("settings.accounts.resetEndpoint")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

function ProviderMenu({ provider, actions }: { provider: ProviderInfo; actions: RowActions }) {
	const { t } = useTranslation();
	const custom = provider.origin === "custom";
	// Plugin providers are defined by their plugin; models.json cannot redirect them.
	if (provider.origin === "plugin") return null;
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button variant="ghost" size="icon-xs" aria-label={t("common.actionsFor", { name: provider.name })}>
					<MoreHorizontal />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end">
				<DropdownMenuItem onSelect={() => actions.edit(provider)}>
					{custom ? t("settings.accounts.editProvider") : t("settings.accounts.editEndpoint")}
				</DropdownMenuItem>
				{(custom || provider.config) && (
					<DropdownMenuItem variant="destructive" onSelect={() => actions.remove(provider)}>
						{custom ? t("settings.accounts.deleteProvider") : t("settings.accounts.resetEndpoint")}
					</DropdownMenuItem>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

function ProviderRow({ provider, actions }: { provider: ProviderInfo; actions: RowActions }) {
	const { t } = useTranslation();
	const flows = useSettings((s) => s.flows);
	const login = useSettings((s) => s.login);
	const logout = useSettings((s) => s.logout);
	const checkinProvider = useSettings((s) => s.checkinProvider);
	const accountState = useSettings((s) => s.providerAccounts[provider.id]);
	const supportsAccount = useApp(
		(s) => s.connection?.status === "connected" && s.connection.capabilities.includes("providers.account"),
	);
	const [busy, setBusy] = useState(false);
	const [detailsOpen, setDetailsOpen] = useState(false);
	const flow = latestFlow(flows, provider.id);
	const showFlow = flow && (flow.status === "running" || flow.status === "failed");
	const running = flow?.status === "running";
	const features = supportsAccount && provider.auth.configured ? provider.accountFeatures : undefined;
	const hasUsage = features?.usage === true;
	const hasCheckin = features?.checkin === true;
	const showAccountPanel = Boolean(features && (detailsOpen || accountState?.checkin || accountState?.checkinError));
	const summaryCheckin = hasCheckin && !accountState?.checkin ? provider.lastCheckin : undefined;

	return (
		<div className="py-3">
			<div className="flex items-center gap-3">
				<span
					className={cn(
						"size-2 shrink-0 rounded-full",
						provider.auth.configured ? "bg-emerald-500" : "bg-muted-foreground/30",
					)}
				/>
				<div className="min-w-0 flex-1">
					<div className="flex items-center gap-2">
						<span className="truncate text-sm font-medium">{provider.name}</span>
						{provider.origin === "plugin" && <Badge variant="secondary">{t("settings.accounts.plugin")}</Badge>}
						{provider.origin === "custom" && <Badge variant="secondary">{t("settings.accounts.custom")}</Badge>}
						{provider.origin === "builtin" && provider.config?.baseUrl && (
							<Badge variant="outline" title={provider.config.baseUrl}>
								{t("settings.accounts.customEndpoint")}
							</Badge>
						)}
					</div>
					<div className="text-xs text-muted-foreground">
						{statusText(provider)}
						{provider.auth.configured && provider.modelCount > 0 && (
							<>
								{" · "}
								{t("settings.accounts.modelCount", { count: provider.modelCount })}
							</>
						)}
					</div>
					{summaryCheckin && (
						<div
							className={cn(
								"mt-0.5 flex items-center gap-1.5 text-xs",
								summaryCheckin.result.outcome === "failed" || summaryCheckin.result.outcome === "captcha"
									? "text-destructive"
									: "text-muted-foreground",
							)}
						>
							{summaryCheckin.source === "auto" && (
								<Badge variant="outline" className="h-4 px-1 text-[10px]">
									{t("settings.accounts.account.autoCheckinSource")}
								</Badge>
							)}
							<span className="truncate">{checkinText(summaryCheckin.result)}</span>
						</div>
					)}
				</div>
				<div className="flex shrink-0 flex-wrap justify-end gap-1.5">
					{!running && hasUsage && (
						<Button variant="ghost" size="xs" onClick={() => setDetailsOpen((open) => !open)}>
							{detailsOpen ? <ChevronUp /> : <ChevronDown />}
							{t("settings.accounts.account.details")}
						</Button>
					)}
					{!running && hasCheckin && (
						<Button
							variant="outline"
							size="xs"
							disabled={accountState?.checkingIn}
							onClick={() => {
								if (hasUsage) setDetailsOpen(true);
								void checkinProvider(provider.id);
							}}
						>
							{accountState?.checkingIn ? <Loader2 className="animate-spin" /> : <CalendarCheck />}
							{t("settings.accounts.account.checkin")}
						</Button>
					)}
					{!running &&
						provider.methods.map((method) => (
							<Button
								key={method.type}
								variant={provider.auth.configured ? "ghost" : "outline"}
								size="xs"
								onClick={() => void login(provider.id, method.type)}
							>
								{method.type === "api_key"
									? provider.stored === "api_key"
										? t("settings.accounts.replaceKey")
										: t("settings.accounts.addKey")
									: provider.stored === "oauth"
										? t("settings.accounts.signInAgain")
										: (method.label ?? t("settings.accounts.signInWith", { name: method.name }))}
							</Button>
						))}
					{provider.stored && !running && (
						<Button
							variant="ghost"
							size="xs"
							disabled={busy}
							onClick={async () => {
								setBusy(true);
								setDetailsOpen(false);
								await logout(provider.id);
								setBusy(false);
							}}
						>
							{busy && <Loader2 className="animate-spin" />}
							{provider.stored === "oauth" ? t("common.signOut") : t("settings.accounts.removeKey")}
						</Button>
					)}
					{!provider.auth.configured && provider.methods.length === 0 && provider.origin !== "custom" && (
						<span className="text-xs text-muted-foreground">{t("settings.accounts.setupEnvironment")}</span>
					)}
					<ProviderMenu provider={provider} actions={actions} />
				</div>
			</div>
			{showAccountPanel && !showFlow && (
				<AccountDetailsPanel
					providerId={provider.id}
					lastCheckin={provider.lastCheckin?.result}
					loadUsage={hasUsage && detailsOpen}
				/>
			)}
			{showFlow && <FlowPanel flow={flow} />}
		</div>
	);
}

function resetCountdown(iso: string, secs: number): string {
	const target = iso ? Date.parse(iso) : secs > 0 ? Date.now() + secs * 1000 : Number.NaN;
	if (!Number.isFinite(target) || target <= Date.now()) return "";
	const totalMinutes = Math.max(1, Math.round((target - Date.now()) / 60_000));
	const days = Math.floor(totalMinutes / 1440);
	const hours = Math.floor((totalMinutes % 1440) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) {
		return hours > 0
			? t("settings.accounts.account.resetsInDays", { days, hours })
			: t("settings.accounts.account.resetsInDaysOnly", { count: days });
	}
	if (hours > 0) return t("settings.accounts.account.resetsInHours", { hours, minutes });
	return t("settings.accounts.account.resetsInMinutes", { count: minutes });
}

function windowAmountText(w: ProviderUsageWindow): string {
	if (w.display) return w.display;
	if (w.used !== null) return t("settings.accounts.account.usedPercent", { percent: Math.round(w.used) });
	if (w.balance !== null) return t("settings.accounts.account.walletLeft", { balance: w.balance, unit: w.unit });
	return "";
}

function checkinText(result: ProviderCheckinResult): string {
	const status = {
		claimed: t("settings.accounts.account.checkinClaimed"),
		done: t("settings.accounts.account.checkinDone"),
		ineligible: t("settings.accounts.account.checkinIneligible"),
		inactive: t("settings.accounts.account.checkinInactive"),
		captcha: t("settings.accounts.account.checkinCaptcha"),
		failed: t("settings.accounts.account.checkinFailed"),
	}[result.outcome];
	const bonus = [
		result.credit > 0 ? t("settings.accounts.account.creditBonus", { credit: result.credit }) : "",
		result.streak > 0 ? t("settings.accounts.account.streak", { count: result.streak }) : "",
	]
		.filter(Boolean)
		.join(" · ");
	return [status, bonus && `(${bonus})`, result.message && `— ${result.message}`].filter(Boolean).join(" ");
}

function AccountDetailsPanel({
	providerId,
	lastCheckin,
	loadUsage,
}: {
	providerId: string;
	lastCheckin?: ProviderCheckinResult;
	loadUsage: boolean;
}) {
	const { t } = useTranslation();
	const state = useSettings((s) => s.providerAccounts[providerId]);
	const loadAccountUsage = useSettings((s) => s.loadAccountUsage);
	const displayCheckin = state?.checkin ?? lastCheckin;

	useEffect(() => {
		if (loadUsage && !state?.usage && !state?.loading && !state?.error) {
			void loadAccountUsage(providerId);
		}
	}, [loadUsage, providerId, state?.usage, state?.loading, state?.error, loadAccountUsage]);

	const usage = state?.usage;
	const meta = usage
		? [
				usage.plan && t("settings.accounts.account.plan", { plan: usage.plan }),
				usage.user && t("settings.accounts.account.account", { user: usage.user }),
				usage.until &&
					(usage.renew === "auto"
						? t("settings.accounts.account.renewsOn", { date: usage.until.slice(0, 10) })
						: t("settings.accounts.account.endsOn", { date: usage.until.slice(0, 10) })),
				usage.balance && t("settings.accounts.account.balance", { balance: usage.balance }),
				usage.resets && usage.resets.count > 0
					? t("settings.accounts.account.resetsCount", { count: usage.resets.count })
					: "",
			].filter(Boolean)
		: [];
	const hasBody =
		usage && (meta.length > 0 || usage.windows.length > 0 || Boolean(usage.error) || usage.signIn === "expired");

	return (
		<div className="mt-3 ml-5 space-y-2.5 rounded-lg bg-muted/50 p-3 text-xs">
			{displayCheckin && (
				<p
					className={cn(
						"whitespace-pre-wrap",
						displayCheckin.outcome === "failed" || displayCheckin.outcome === "captcha"
							? "text-destructive"
							: "text-foreground",
					)}
				>
					{checkinText(displayCheckin)}
				</p>
			)}
			{state?.checkinError && !displayCheckin && (
				<p className="whitespace-pre-wrap text-destructive">{state.checkinError}</p>
			)}

			{loadUsage && (
				<>
					{state?.loading && !usage && (
						<p className="flex items-center gap-2 text-muted-foreground">
							<Loader2 className="size-3.5 animate-spin" />
							{t("settings.accounts.account.loading")}
						</p>
					)}

					{state?.error && <p className="whitespace-pre-wrap text-destructive">{state.error}</p>}

					{usage && (
						<div className="space-y-2.5">
							<div className="flex items-start justify-between gap-2">
								<div className="flex flex-wrap gap-x-3 gap-y-1 text-muted-foreground">
									{meta.map((item) => (
										<span key={item}>{item}</span>
									))}
									{!hasBody && <span>{t("settings.accounts.account.empty")}</span>}
								</div>
								<Button
									variant="ghost"
									size="icon-xs"
									disabled={state?.loading}
									title={t("settings.accounts.account.refresh")}
									aria-label={t("settings.accounts.account.refresh")}
									onClick={() => void loadAccountUsage(providerId)}
								>
									<RefreshCw className={cn("size-3.5", state?.loading && "animate-spin")} />
								</Button>
							</div>

							{usage.signIn === "expired" && (
								<p className="text-destructive">{t("settings.accounts.account.sessionExpired")}</p>
							)}
							{usage.error && <p className="whitespace-pre-wrap text-destructive">{usage.error}</p>}

							{usage.windows.length > 0 && (
								<div className="space-y-2">
									{usage.windows.map((w, index) => {
										const amount = windowAmountText(w);
										const reset = resetCountdown(w.resetsAt, w.resetSecs);
										const pct = w.used === null ? null : Math.min(100, Math.max(0, w.used));
										return (
											// biome-ignore lint/suspicious/noArrayIndexKey: plugin windows have no unique id
											<div key={`${w.name}-${index}`} className="space-y-1">
												<div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5">
													<span className="font-medium text-foreground">
														{w.name || t("settings.accounts.account.windowFallback")}
													</span>
													<span className="text-muted-foreground">{[amount, reset].filter(Boolean).join(" · ")}</span>
												</div>
												{pct !== null && (
													<div className="h-1.5 overflow-hidden rounded-full bg-muted">
														<div
															className={cn(
																"h-full rounded-full transition-all",
																w.used !== null && w.used >= 95
																	? "bg-destructive"
																	: w.used !== null && w.used >= 80
																		? "bg-amber-500"
																		: "bg-primary",
															)}
															style={{ width: `${pct}%` }}
														/>
													</div>
												)}
											</div>
										);
									})}
								</div>
							)}
						</div>
					)}
				</>
			)}
		</div>
	);
}

function CopyButton({ text }: { text: string }) {
	const { t } = useTranslation();
	const [copied, setCopied] = useState(false);
	return (
		<Button
			variant="ghost"
			size="icon-xs"
			aria-label={t("common.copy")}
			onClick={() => {
				void navigator.clipboard.writeText(text).then(() => {
					setCopied(true);
					setTimeout(() => setCopied(false), 1500);
				});
			}}
		>
			{copied ? <Check /> : <Copy />}
		</Button>
	);
}

/** A login in progress: links and codes from the provider, and the question it waits on. */
function FlowPanel({ flow }: { flow: AuthFlow }) {
	const { t } = useTranslation();
	const cancelFlow = useSettings((s) => s.cancelFlow);
	const dismissFlow = useSettings((s) => s.dismissFlow);
	const running = flow.status === "running";
	// Latest link / code wins; progress shows only its newest message.
	const authUrl = flow.events.findLast((e) => e.type === "auth_url");
	const deviceCode = flow.events.findLast((e) => e.type === "device_code");
	const progress = flow.events.findLast((e) => e.type === "progress");
	const infos = flow.events.filter((e) => e.type === "info");

	return (
		<div className="mt-3 ml-5 space-y-3 rounded-lg bg-muted/50 p-3 text-sm">
			{infos.map((info, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: append-only event list
				<div key={i} className="space-y-1">
					<p className="whitespace-pre-wrap">{info.message}</p>
					{info.links?.map((link) => (
						<a
							key={link.url}
							href={link.url}
							target="_blank"
							rel="noopener noreferrer"
							className="flex items-center gap-1 text-xs text-primary underline-offset-2 hover:underline"
						>
							<ExternalLink className="size-3" />
							{link.label ?? link.url}
						</a>
					))}
				</div>
			))}

			{running && deviceCode && (
				<div className="space-y-2">
					<p className="text-muted-foreground">{t("settings.accounts.deviceCode")}</p>
					<div className="flex items-center gap-2">
						<code className="rounded-md border bg-background px-3 py-1.5 font-mono text-lg tracking-widest">
							{deviceCode.userCode}
						</code>
						<CopyButton text={deviceCode.userCode} />
					</div>
					<Button size="sm" asChild>
						<a href={deviceCode.verificationUri} target="_blank" rel="noopener noreferrer">
							<ExternalLink />
							{t("settings.accounts.openHost", { host: new URL(deviceCode.verificationUri).host })}
						</a>
					</Button>
				</div>
			)}

			{running && authUrl && !deviceCode && (
				<div className="space-y-2">
					<p className="text-muted-foreground">{authUrl.instructions ?? t("settings.accounts.finishInBrowser")}</p>
					<Button size="sm" asChild>
						<a href={authUrl.url} target="_blank" rel="noopener noreferrer">
							<ExternalLink />
							{t("common.openSignIn")}
						</a>
					</Button>
				</div>
			)}

			{running && flow.prompt && <PromptForm key={flow.prompt.id} flowId={flow.flowId} prompt={flow.prompt} />}

			{running && !flow.prompt && (
				<p className="flex items-center gap-2 text-xs text-muted-foreground">
					<Loader2 className="size-3.5 animate-spin" />
					{progress?.message ??
						(authUrl || deviceCode ? t("settings.accounts.waiting") : t("settings.accounts.starting"))}
				</p>
			)}

			{flow.status === "failed" && (
				<p className="text-xs whitespace-pre-wrap text-destructive">
					{t("settings.accounts.signInFailed", { error: flow.error ?? t("settings.accounts.unknownError") })}
				</p>
			)}

			<div className="flex justify-end">
				{running ? (
					<Button variant="ghost" size="xs" onClick={() => void cancelFlow(flow.flowId)}>
						{t("common.cancel")}
					</Button>
				) : (
					<Button variant="ghost" size="xs" onClick={() => dismissFlow(flow.flowId)}>
						<X />
						{t("settings.accounts.dismiss")}
					</Button>
				)}
			</div>
		</div>
	);
}

function PromptForm({ flowId, prompt }: { flowId: string; prompt: AuthPromptInfo }) {
	const { t } = useTranslation();
	const respondFlow = useSettings((s) => s.respondFlow);
	const [value, setValue] = useState("");
	const [sending, setSending] = useState(false);
	const remoteName = useRemoteEnvironmentName();
	const submit = async (answer: string) => {
		setSending(true);
		await respondFlow(flowId, prompt.id, answer);
		setSending(false);
	};

	if (prompt.type === "select") {
		return (
			<div className="space-y-2">
				<p>{prompt.message}</p>
				<div className="space-y-1">
					{prompt.options?.map((option) => (
						<button
							key={option.id}
							type="button"
							disabled={sending}
							onClick={() => void submit(option.id)}
							className="block w-full rounded-md border bg-background px-3 py-2 text-left hover:bg-muted disabled:opacity-50"
						>
							<div>{option.label}</div>
							{option.description && <div className="text-xs text-muted-foreground">{option.description}</div>}
						</button>
					))}
				</div>
			</div>
		);
	}

	return (
		<form
			className="space-y-2"
			onSubmit={(e) => {
				e.preventDefault();
				if (value.trim()) void submit(value.trim());
			}}
		>
			<label htmlFor={`prompt-${prompt.id}`} className="block whitespace-pre-wrap">
				{prompt.message}
			</label>
			{remoteName && prompt.type === "manual_code" && (
				<p className="text-xs text-muted-foreground">{t("settings.accounts.remoteCallback", { name: remoteName })}</p>
			)}
			<div className="flex gap-2">
				<Input
					id={`prompt-${prompt.id}`}
					type={prompt.type === "secret" ? "password" : "text"}
					autoComplete="off"
					value={value}
					onChange={(e) => setValue(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Enter" && e.nativeEvent.isComposing) e.preventDefault();
					}}
					placeholder={prompt.placeholder ?? (prompt.type === "manual_code" ? t("settings.accounts.pasteCode") : "")}
					className="h-8 flex-1 bg-background font-mono text-xs"
					autoFocus
				/>
				<Button type="submit" size="sm" disabled={!value.trim() || sending}>
					{sending && <Loader2 className="animate-spin" />}
					{prompt.type === "secret" ? t("common.save") : t("settings.accounts.continue")}
				</Button>
			</div>
		</form>
	);
}
