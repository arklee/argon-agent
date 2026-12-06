import type { DesktopLinkFailure, ProtocolError, SshTarget } from "@argon/shared";
import { Laptop, RefreshCw, ShieldAlert } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { EnvironmentSwitcher } from "@/components/EnvironmentSwitcher";
import { InstallRuntimeAction } from "@/components/RuntimeInstall";
import { Button } from "@/components/ui/button";
import { t as translate } from "@/i18n";
import { useActiveConnection, useDesktop } from "@/stores/desktop";

/** Readable text for a fatal connection error; a version mismatch names the side to upgrade. */
export function connectionErrorText(error: ProtocolError, name: string, failure?: DesktopLinkFailure): string {
	const mismatch = error.mismatch;
	if (error.code === "protocol_mismatch" && mismatch) {
		return mismatch.upgrade === "backend"
			? translate("connection.upgradeBackend", {
					name,
					backend: String(mismatch.backend.version),
					min: String(mismatch.client.min),
				})
			: translate("connection.upgradeClient", {
					name,
					client: String(mismatch.client.version),
					min: String(mismatch.backend.min),
				});
	}
	switch (failure) {
		case "auth":
			return translate("connection.errorSummary.auth");
		case "auth_canceled":
			return translate("connection.errorSummary.auth_canceled");
		case "host_key":
			return translate("connection.errorSummary.host_key");
		case "host_key_changed":
			return translate("connection.errorSummary.host_key_changed");
		case "runtime_missing":
			return translate("connection.errorSummary.runtime_missing");
		case "stop_unconfirmed":
			return translate("connection.errorSummary.stop_unconfirmed");
		case "wsl_missing":
			return translate("connection.errorSummary.wsl_missing");
		case "wsl_keepalive":
			return translate("connection.errorSummary.wsl_keepalive");
		default:
			if (error.message === "Stop not confirmed") {
				return translate("connection.errorSummary.stop_unconfirmed");
			}
			return error.message;
	}
}

const HINTED = new Set<DesktopLinkFailure>([
	"wsl_missing",
	"wsl_keepalive",
	"auth",
	"auth_canceled",
	"host_key",
	"host_key_changed",
	"runtime_missing",
	"unsupported",
	"network",
	"unreachable",
	"start_timeout",
	"service_failed",
	"stop_unconfirmed",
]);

function targetText(target: SshTarget | undefined): string {
	if (!target) return "—";
	return `${target.user}@${target.hostname}${target.port === 22 ? "" : `:${target.port}`}`;
}

/** The alias now points elsewhere, or a different Argon environment answered: the user decides. */
function IdentityChange() {
	const { t } = useTranslation();
	const change = useDesktop((s) => s.identityChange);
	const confirmIdentity = useDesktop((s) => s.confirmIdentity);
	if (!change) return null;
	const targetChanged = change.expected.target && change.actual.target;
	return (
		<div className="space-y-3 rounded-md border border-amber-500/40 bg-amber-500/5 p-3 text-sm">
			<div className="flex items-center gap-2 font-medium">
				<ShieldAlert className="size-4 text-amber-600" />
				{t("connection.identity.title")}
			</div>
			<p className="text-muted-foreground">{t("connection.identity.description")}</p>
			<dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono text-xs">
				<dt className="text-muted-foreground">{t("connection.identity.before")}</dt>
				<dd className="truncate">
					{targetChanged ? targetText(change.expected.target) : (change.expected.environmentId ?? "—")}
				</dd>
				<dt className="text-muted-foreground">{t("connection.identity.now")}</dt>
				<dd className="truncate">
					{targetChanged ? targetText(change.actual.target) : (change.actual.environmentId ?? "—")}
				</dd>
			</dl>
			<Button size="sm" variant="outline" onClick={() => void confirmIdentity()}>
				{t("connection.identity.trust")}
			</Button>
		</div>
	);
}

/**
 * Desktop shell: the active environment cannot be used (version mismatch, SSH auth / host key, missing
 * runtime, identity change, or unconfirmed stop). Provides localized guidance, a real retry action
 * (which clears paused flags), and a one-click button back to this computer.
 */
export function ConnectionFailed({ error }: { error: ProtocolError }) {
	const { t } = useTranslation();
	const active = useActiveConnection();
	const link = useDesktop((s) => s.link);
	const retryConnection = useDesktop((s) => s.retryConnection);
	const switchTo = useDesktop((s) => s.switchTo);
	const switching = useDesktop((s) => s.switching);
	const name = active?.kind === "local" ? t("environments.local") : (active?.label ?? "Argon");
	const rawFailure = link?.state === "lost" ? link.failure : undefined;
	const failure: DesktopLinkFailure | undefined =
		rawFailure ?? (error.message === "Stop not confirmed" ? "stop_unconfirmed" : undefined);
	const runtime = useDesktop((s) => s.runtime);
	const refreshRuntime = useDesktop((s) => s.refreshRuntime);
	const installable = runtime?.available !== undefined;
	const isRemote = active !== undefined && active.id !== "local";
	const needsRuntime = failure === "runtime_missing" || failure === "unsupported";
	const refreshedKey = useRef<string | undefined>(undefined);

	useEffect(() => {
		if (!needsRuntime || !isRemote || !runtime || runtime.available) return;
		const key = `${active?.id ?? ""}:${failure}`;
		if (refreshedKey.current === key) return;
		refreshedKey.current = key;
		void refreshRuntime();
	}, [needsRuntime, isRemote, runtime, active?.id, failure, refreshRuntime]);

	return (
		<div className="flex h-full items-center justify-center p-6">
			<div className="w-full max-w-md space-y-4">
				<h1 className="text-xl font-semibold">{t("connection.failedTitle", { name })}</h1>
				<p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
					{connectionErrorText(error, name, failure)}
				</p>
				{failure && HINTED.has(failure) && !(installable && failure === "runtime_missing") && (
					<p className="text-sm text-muted-foreground">
						{active?.kind === "local" && failure === "unreachable"
							? t("connection.failure.unreachableLocal")
							: t(`connection.failure.${failure as "auth"}`, { alias: active?.alias ?? name })}
					</p>
				)}
				{failure === "identity_changed" && <IdentityChange />}
				{installable && needsRuntime && <InstallRuntimeAction />}
				{isRemote && needsRuntime && !installable && runtime?.manifestError && (
					<div>
						<Button size="sm" variant="outline" onClick={() => void refreshRuntime()}>
							<RefreshCw />
							{t("runtime.checkManifest")}
						</Button>
					</div>
				)}
				<div className="flex flex-wrap items-center gap-2">
					<Button variant="default" onClick={() => void retryConnection()}>
						<RefreshCw />
						{t("connection.retry")}
					</Button>
					{isRemote && (
						<Button variant="outline" disabled={switching !== undefined} onClick={() => void switchTo("local")}>
							<Laptop />
							{t("connection.switchToLocal")}
						</Button>
					)}
				</div>
				<div className="flex items-center gap-2 rounded-md border px-3 py-2 text-xs text-muted-foreground">
					<EnvironmentSwitcher />
				</div>
			</div>
		</div>
	);
}
