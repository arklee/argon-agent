import type { DesktopConnection, DesktopRemedy } from "@argon/shared";
import {
	Check,
	ChevronsUpDown,
	Download,
	FileText,
	Laptop,
	LoaderCircle,
	Plus,
	RefreshCw,
	RotateCw,
	Server,
	Wrench,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { FixConfirmDialog, RemoteLogDialog, StopServiceDialog } from "@/components/RemoteStatus";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";
import { useActiveConnection, useDesktop } from "@/stores/desktop";

function ConnectionIcon({ connection, className }: { connection?: DesktopConnection; className?: string }) {
	const Icon = !connection || connection.kind === "local" ? Laptop : Server;
	return <Icon className={cn("size-3.5 shrink-0", className)} />;
}

/** Green when connected, red when the connection failed for good, pulsing amber while (re)connecting. */
export function ConnectionDot() {
	const { t } = useTranslation();
	const connection = useApp((s) => s.connection);
	return (
		<span
			className={cn(
				"size-2 shrink-0 rounded-full",
				connection?.status === "connected"
					? "bg-emerald-500"
					: connection?.status === "failed"
						? "bg-destructive"
						: "animate-pulse bg-amber-500",
			)}
			title={connection && t(`connection.status.${connection.status}`)}
		/>
	);
}

/**
 * Sidebar footer: which environment this window shows. In the desktop shell with more than one
 * environment it is a menu; choosing another reloads the window onto it (never a silent fallback).
 */
export function EnvironmentSwitcher() {
	const { t } = useTranslation();
	const environment = useApp((s) => s.environment);
	const {
		connections,
		activeId,
		switching,
		switchTo,
		sshAvailable,
		wslAvailable,
		runtime,
		install,
		remote: remoteStatus,
		refreshRuntime,
	} = useDesktop();
	const active = useActiveConnection();
	const [stopping, setStopping] = useState(false);
	const [confirm, setConfirm] = useState<DesktopRemedy | undefined>();
	const [logOpen, setLogOpen] = useState(false);

	const remote = active?.kind === "wsl" || active?.kind === "ssh";
	const status = remote ? runtime?.status : undefined;
	const busy = remoteStatus?.progress !== undefined || install?.phase === "stopping";

	// The backend's own name once connected; until then what the desktop calls the connection.
	const name =
		(active?.kind === "wsl" ? active.label : environment?.name) ??
		(active?.kind === "local" ? t("environments.local") : active?.label) ??
		"—";

	if (connections.length < 2 && !sshAvailable && !wslAvailable) {
		return (
			<div className="flex min-w-0 flex-1 items-center gap-2">
				{active ? <ConnectionIcon connection={active} /> : <Server className="size-3.5 shrink-0" />}
				<span className="min-w-0 flex-1 truncate" title={environment?.homeDir}>
					{name}
				</span>
				<ConnectionDot />
			</div>
		);
	}

	const runtimeLabel = (() => {
		const ver = runtime?.remoteVersion ?? "—";
		switch (status) {
			case "up_to_date":
				return t("runtime.statusUpToDate", { version: ver });
			case "dev":
				return t("runtime.statusDev");
			case "update_available":
				return t("runtime.statusUpdate", { current: ver, available: runtime?.available?.version ?? "" });
			case "restart_required":
				return t("runtime.statusRestart", { current: ver, installed: runtime?.installedVersion ?? "" });
			case "ahead":
				return t("runtime.statusAhead", { version: ver });
			default:
				return t("runtime.backendVersion", { version: ver });
		}
	})();

	return (
		<>
			<StopServiceDialog open={stopping} onOpenChange={setStopping} />
			<FixConfirmDialog remedy={confirm} onOpenChange={(open) => !open && setConfirm(undefined)} />
			<RemoteLogDialog open={logOpen} onOpenChange={setLogOpen} />
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<button
						type="button"
						className="-mx-1.5 flex min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 py-1 text-left outline-none hover:bg-accent hover:text-accent-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
						title={t("environments.switch")}
					>
						<ConnectionIcon connection={active} />
						<span className="min-w-0 flex-1 truncate">{name}</span>
						<ConnectionDot />
						{status === "update_available" && (
							<span className="shrink-0 text-xs text-amber-600 dark:text-amber-400">{t("runtime.update")}</span>
						)}
						{status === "restart_required" && (
							<span className="shrink-0 text-xs text-amber-600 dark:text-amber-400">{t("runtime.badgeRestart")}</span>
						)}
						<ChevronsUpDown className="size-3 shrink-0 opacity-60" />
					</button>
				</DropdownMenuTrigger>
				<DropdownMenuContent side="top" align="start" className="w-64">
					<DropdownMenuLabel className="text-xs text-muted-foreground">{t("environments.title")}</DropdownMenuLabel>
					{connections.map((connection) => {
						const isActive = connection.id === activeId;
						return (
							<DropdownMenuItem
								key={connection.id}
								disabled={switching !== undefined}
								onSelect={() => void switchTo(connection.id)}
								className="items-start gap-2"
							>
								<ConnectionIcon connection={connection} className="mt-0.5" />
								<span className="min-w-0 flex-1">
									<span className="block truncate">
										{connection.kind === "local" ? t("environments.local") : connection.label}
									</span>
									<span className="block truncate text-xs text-muted-foreground">
										{connection.kind === "local"
											? [
													isActive ? environment?.name : undefined,
													connection.localMode === "service" ? t("environments.localService") : undefined,
												]
													.filter(Boolean)
													.join(" · ") || undefined
											: connection.detail}
									</span>
								</span>
								{switching === connection.id ? (
									<LoaderCircle className="mt-0.5 size-3.5 animate-spin" />
								) : (
									isActive && <Check className="mt-0.5 size-3.5" />
								)}
							</DropdownMenuItem>
						);
					})}
					{remote && (
						<>
							<DropdownMenuSeparator />
							<DropdownMenuLabel className="text-xs text-muted-foreground">{runtimeLabel}</DropdownMenuLabel>
							{status === "update_available" && runtime?.available && (
								<DropdownMenuItem disabled={busy} onSelect={() => setConfirm("update_restart")}>
									<Download className="size-3.5" />
									{t("runtime.updateAndRestartVersion", { version: runtime.available.version })}
								</DropdownMenuItem>
							)}
							{!runtime?.available && runtime?.manifestError && (
								<DropdownMenuItem disabled={busy} onSelect={() => void refreshRuntime()}>
									<RefreshCw className="size-3.5" />
									{t("runtime.checkManifest")}
								</DropdownMenuItem>
							)}
							<DropdownMenuItem disabled={busy} onSelect={() => setConfirm("restart")}>
								<RotateCw className="size-3.5" />
								{status === "restart_required" && runtime?.installedVersion
									? t("runtime.restartToActivate", { version: runtime.installedVersion })
									: t("remote.action.restart")}
							</DropdownMenuItem>
							{runtime?.available && (
								<DropdownMenuItem disabled={busy} onSelect={() => setConfirm("repair")}>
									<Wrench className="size-3.5" />
									{t("remote.action.repair")}
								</DropdownMenuItem>
							)}
							<DropdownMenuItem onSelect={() => setLogOpen(true)}>
								<FileText className="size-3.5" />
								{t("remote.log.open")}
							</DropdownMenuItem>
						</>
					)}
					{active?.kind === "wsl" && (
						<DropdownMenuItem disabled={busy} onSelect={() => setStopping(true)}>
							{t("runtime.stop")}
						</DropdownMenuItem>
					)}
					{(sshAvailable || wslAvailable) && (
						<>
							<DropdownMenuSeparator />
							<DropdownMenuItem onSelect={() => useDesktop.setState({ manageOpen: true })}>
								<Plus className="size-3.5" />
								{t(wslAvailable ? "environments.wsl.manage" : "environments.ssh.manage")}
							</DropdownMenuItem>
						</>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
		</>
	);
}
