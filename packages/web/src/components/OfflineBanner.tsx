import type { DesktopLinkFailure } from "@argon/shared";
import { Download, Laptop, LoaderCircle, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { installBusy } from "@/components/RuntimeInstall";
import { Button } from "@/components/ui/button";
import { t as translate } from "@/i18n";
import { formatBytes } from "@/lib/format";
import { useApp } from "@/stores/app";
import { useActiveConnection, useDesktop } from "@/stores/desktop";

function describeLinkFailure(name: string, failure: DesktopLinkFailure | undefined, reason: string): string {
	switch (failure) {
		case "network": {
			if (/refused/i.test(reason)) return translate("connection.banner.sshRefused", { name });
			if (/timed out/i.test(reason)) return translate("connection.banner.sshTimeout", { name });
			if (/resolved/i.test(reason)) return translate("connection.banner.sshResolve", { name });
			if (/unreachable/i.test(reason)) return translate("connection.banner.sshUnreachable", { name });
			if (/closed/i.test(reason)) return translate("connection.banner.sshClosed", { name });
			return translate("connection.banner.sshGeneric", { name });
		}
		case "unreachable":
			return translate("connection.banner.serviceUnreachable", { name });
		case "start_timeout":
			return translate("connection.banner.serviceStartTimeout", { name });
		case "service_failed":
			return translate("connection.banner.serviceFailed", { name });
		case "link_timeout":
			return translate("connection.banner.linkTimeout", { name });
		case "remote_ended":
			return translate("connection.banner.remoteEnded", { name });
		default:
			return reason
				? translate("connection.linkLost", { name, reason })
				: translate("connection.banner.remoteEnded", { name });
	}
}

/**
 * Unified top status banner for all non-connected states (initial connect, service restart/stop,
 * and automatic reconnect after drops). Preserves the previous failure reason while retrying so the
 * UI never alternates between two different banners.
 */
export function OfflineBanner() {
	const { t } = useTranslation();
	const connection = useApp((s) => s.connection);
	const reconnectNow = useApp((s) => s.reconnectNow);
	const environmentName = useApp((s) => s.environment?.name);
	const desktopAvailable = useDesktop((s) => s.available);
	const link = useDesktop((s) => s.link);
	const runtime = useDesktop((s) => s.runtime);
	const install = useDesktop((s) => s.install);
	const installRuntime = useDesktop((s) => s.installRuntime);
	const switching = useDesktop((s) => s.switching);
	const switchTo = useDesktop((s) => s.switchTo);
	const activeConnection = useActiveConnection();

	const retryInMs = connection?.status === "disconnected" ? connection.retryInMs : undefined;
	const [seconds, setSeconds] = useState(Math.ceil((retryInMs ?? 0) / 1000));

	useEffect(() => {
		if (retryInMs === undefined) return;
		setSeconds(Math.ceil(retryInMs / 1000));
		const deadline = Date.now() + retryInMs;
		const timer = window.setInterval(() => setSeconds(Math.max(0, Math.ceil((deadline - Date.now()) / 1000))), 250);
		return () => window.clearInterval(timer);
	}, [retryInMs]);

	const isRemote = activeConnection !== undefined && activeConnection.id !== "local";
	const name =
		(activeConnection?.kind === "wsl" ? activeConnection.label : environmentName) ?? activeConnection?.label ?? "Argon";

	const returnToLocalButton =
		desktopAvailable && isRemote ? (
			<Button size="xs" variant="outline" disabled={switching !== undefined} onClick={() => void switchTo("local")}>
				<Laptop />
				{t("connection.switchToLocal")}
			</Button>
		) : null;

	// 1. Active user-initiated service restart or stop: show calm maintenance progress, never an error banner.
	const maintenancePhase =
		install?.phase === "restarting" || install?.phase === "stopping"
			? install.phase
			: link?.state === "connecting" && (link.step === "restarting" || link.step === "stopping")
				? link.step
				: undefined;
	if (maintenancePhase) {
		return (
			<div
				role="status"
				className="flex flex-wrap items-center justify-between gap-3 border-b bg-muted/60 px-4 py-1.5 text-sm text-muted-foreground"
			>
				<span className="flex min-w-0 items-center gap-2">
					<LoaderCircle className="size-3.5 shrink-0 animate-spin" />
					<span className="truncate">
						{t(maintenancePhase === "stopping" ? "connection.stoppingService" : "connection.restartingService", {
							name,
						})}
					</span>
				</span>
				{returnToLocalButton}
			</div>
		);
	}

	if (install && installBusy(install)) {
		return (
			<div
				role="status"
				className="flex flex-wrap items-center justify-between gap-3 border-b bg-muted/60 px-4 py-1.5 text-sm text-muted-foreground"
			>
				<span className="flex min-w-0 items-center gap-2">
					<LoaderCircle className="size-3.5 shrink-0 animate-spin" />
					<span className="truncate">{t(`runtime.phase.${install.phase}`)}</span>
					{install.total !== undefined && (
						<span className="shrink-0 tabular-nums">
							{formatBytes(install.done ?? 0)} / {formatBytes(install.total)}
						</span>
					)}
				</span>
				{returnToLocalButton}
			</div>
		);
	}

	if (connection?.status === "connected" || connection?.status === "failed" || !connection) {
		return null;
	}

	const effectiveFailure =
		link?.state === "lost"
			? { reason: link.reason, failure: link.failure }
			: link?.state === "connecting"
				? link.lastFailure
				: undefined;

	// 2. First connection attempt before any failure occurred.
	if (connection.status === "connecting" && connection.attempt === 0 && !effectiveFailure) {
		if (!isRemote) return null;
		const stepText =
			link?.state === "connecting" && link.step === "bridging"
				? t("connection.connectingBridge", { name })
				: t("connection.connectingHost", { name });
		return (
			<div
				role="status"
				className="flex flex-wrap items-center justify-between gap-3 border-b bg-muted/60 px-4 py-1.5 text-sm text-muted-foreground"
			>
				<span className="flex min-w-0 items-center gap-2">
					<LoaderCircle className="size-3.5 shrink-0 animate-spin" />
					<span className="truncate">{stepText}</span>
				</span>
				{returnToLocalButton}
			</div>
		);
	}

	// 3. Disconnected or retrying after a failure: single stable line + Retry now + Switch to local.
	const summary =
		isRemote && effectiveFailure
			? describeLinkFailure(name, effectiveFailure.failure, effectiveFailure.reason)
			: isRemote
				? t("connection.banner.remoteEnded", { name })
				: desktopAvailable
					? t("connection.banner.localOffline")
					: retryInMs === undefined
						? t("connection.offline")
						: t("connection.offlineCountdown", { seconds });

	const isRetryingNow = connection.status === "connecting";
	const suffix =
		isRemote || desktopAvailable
			? isRetryingNow
				? t("connection.retrying")
				: retryInMs !== undefined
					? t("connection.retryCountdown", { seconds })
					: t("connection.retrying")
			: undefined;

	const canReinstall =
		desktopAvailable &&
		isRemote &&
		runtime?.available !== undefined &&
		(effectiveFailure?.failure === "service_failed" ||
			effectiveFailure?.failure === "remote_ended" ||
			effectiveFailure?.failure === "unreachable" ||
			effectiveFailure?.failure === "start_timeout");

	return (
		<div
			role="status"
			className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b bg-amber-500/10 px-4 py-1.5 text-sm"
		>
			<div className="flex min-w-0 flex-1 items-center gap-2">
				{isRetryingNow && (
					<LoaderCircle className="size-3.5 shrink-0 animate-spin text-amber-600 dark:text-amber-400" />
				)}
				<span className="truncate">
					{summary}
					{suffix ? ` · ${suffix}` : ""}
				</span>
			</div>
			<div className="flex shrink-0 items-center gap-2">
				{connection.status === "disconnected" && (
					<Button size="xs" variant="outline" onClick={() => reconnectNow()}>
						<RefreshCw />
						{t("connection.retryNow")}
					</Button>
				)}
				{canReinstall && (
					<Button size="xs" variant="outline" disabled={installBusy(install)} onClick={() => void installRuntime()}>
						<Download />
						{t("runtime.reinstall")}
					</Button>
				)}
				{returnToLocalButton}
			</div>
		</div>
	);
}
