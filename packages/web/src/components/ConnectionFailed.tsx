import type { DesktopLinkFailure, ProtocolError, SshTarget } from "@argon/shared";
import { RefreshCw, ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { EnvironmentSwitcher } from "@/components/EnvironmentSwitcher";
import { InstallRuntimeAction } from "@/components/RuntimeInstall";
import { Button } from "@/components/ui/button";
import { t as translate } from "@/i18n";
import { useActiveConnection, useDesktop } from "@/stores/desktop";

/** Readable text for a fatal connection error; a version mismatch names the side to upgrade. */
export function connectionErrorText(error: ProtocolError, name: string): string {
	const mismatch = error.mismatch;
	if (error.code !== "protocol_mismatch" || !mismatch) return error.message;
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

const HINTED: DesktopLinkFailure[] = [
	"wsl_missing",
	"wsl_keepalive",
	"auth",
	"host_key",
	"runtime_missing",
	"unsupported",
	"network",
	"unreachable",
];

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
 * runtime, identity change). No token form here — the desktop owns credentials; the way out is fixing
 * the cause and retrying, or another environment.
 */
export function ConnectionFailed({ error }: { error: ProtocolError }) {
	const { t } = useTranslation();
	const active = useActiveConnection();
	const link = useDesktop((s) => s.link);
	const name = active?.kind === "local" ? t("environments.local") : (active?.label ?? "Argon");
	const failure = link?.state === "lost" ? link.failure : undefined;
	const installable = useDesktop((s) => s.runtime?.available !== undefined);
	return (
		<div className="flex h-full items-center justify-center p-6">
			<div className="w-full max-w-md space-y-4">
				<h1 className="text-xl font-semibold">{t("connection.failedTitle", { name })}</h1>
				<p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
					{connectionErrorText(error, name)}
				</p>
				{failure && HINTED.includes(failure) && !(installable && failure === "runtime_missing") && (
					<p className="text-sm text-muted-foreground">
						{active?.kind === "local" && failure === "unreachable"
							? t("connection.failure.unreachableLocal")
							: t(`connection.failure.${failure as "auth"}`, { alias: active?.alias ?? name })}
					</p>
				)}
				{failure === "identity_changed" && <IdentityChange />}
				{installable && (failure === "runtime_missing" || failure === "unsupported") && <InstallRuntimeAction />}
				<div className="flex items-center gap-2">
					<Button variant="outline" onClick={() => window.location.reload()}>
						<RefreshCw />
						{t("connection.retry")}
					</Button>
				</div>
				<div className="flex items-center gap-2 rounded-md border px-3 py-2 text-xs text-muted-foreground">
					<EnvironmentSwitcher />
				</div>
			</div>
		</div>
	);
}
