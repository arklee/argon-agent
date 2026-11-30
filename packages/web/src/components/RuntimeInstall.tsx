import type { DesktopInstallState, DesktopReleaseSource } from "@argon/shared";
import { Download, LoaderCircle, RotateCw } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatBytes } from "@/lib/format";
import { useApp } from "@/stores/app";
import { useActiveConnection, useDesktop } from "@/stores/desktop";

const BUSY: DesktopInstallState["phase"][] = [
	"probing",
	"downloading",
	"uploading",
	"installing",
	"restarting",
	"stopping",
];

export function installBusy(install: DesktopInstallState | undefined): boolean {
	return install !== undefined && BUSY.includes(install.phase);
}

/** One line of install / restart progress, with a bar while bytes are moving. */
export function InstallProgress({ install }: { install: DesktopInstallState }) {
	const { t } = useTranslation();
	const fraction = install.total ? Math.min(1, (install.done ?? 0) / install.total) : undefined;
	if (install.phase === "failed")
		return (
			<p className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
				{t("runtime.failed", { message: install.message ?? "" })}
			</p>
		);
	return (
		<div className="space-y-1.5" role="status">
			<div className="flex items-center gap-2 text-sm text-muted-foreground">
				{installBusy(install) && <LoaderCircle className="size-3.5 animate-spin" />}
				<span className="min-w-0 flex-1 truncate">{t(`runtime.phase.${install.phase}`)}</span>
				{install.total !== undefined && (
					<span className="tabular-nums">
						{formatBytes(install.done ?? 0)} / {formatBytes(install.total)}
					</span>
				)}
			</div>
			{fraction !== undefined && (
				<div className="h-1 overflow-hidden rounded-full bg-muted">
					<div className="h-full bg-primary transition-[width]" style={{ width: `${fraction * 100}%` }} />
				</div>
			)}
		</div>
	);
}

/** "Install Argon on <host>" for a remote without (a compatible) runtime. */
export function InstallRuntimeAction() {
	const { t } = useTranslation();
	const runtime = useDesktop((s) => s.runtime);
	const install = useDesktop((s) => s.install);
	const installRuntime = useDesktop((s) => s.installRuntime);
	const source = useDesktop((s) => s.update?.source);
	const setUpdatePreferences = useDesktop((s) => s.setUpdatePreferences);
	const active = useActiveConnection();
	if (!runtime?.available) return null;
	const busy = installBusy(install);
	return (
		<div className="space-y-3 rounded-md border p-3">
			<p className="text-sm">
				{t("runtime.installPrompt", {
					name: active?.label ?? "",
					version: runtime.available.version,
					size: formatBytes(runtime.available.size),
				})}
			</p>
			{install && install.phase !== "done" && <InstallProgress install={install} />}
			<div className="flex flex-wrap items-center gap-2">
				<Button size="sm" disabled={busy} onClick={() => void installRuntime()}>
					<Download />
					{t("runtime.install")}
				</Button>
				{source && (
					<Select
						value={source}
						disabled={busy}
						onValueChange={(next) => void setUpdatePreferences({ source: next as DesktopReleaseSource })}
					>
						<SelectTrigger size="sm" className="w-40" aria-label={t("settings.general.updates.source")}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent position="popper">
							<SelectItem value="github">{t("settings.general.updates.sourceGithub")}</SelectItem>
							<SelectItem value="cnb">{t("settings.general.updates.sourceCnb")}</SelectItem>
						</SelectContent>
					</Select>
				)}
			</div>
		</div>
	);
}

/**
 * Connected to a remote whose service runs an older Argon (or has a newly unpacked version waiting
 * for a service restart). Driven by authoritative `runtime.status` so `dev` or newer remotes never
 * trigger false update prompts, and pre-installed updates survive reloads.
 */
export function RuntimeUpdateBanner() {
	const { t } = useTranslation();
	const runtime = useDesktop((s) => s.runtime);
	const install = useDesktop((s) => s.install);
	const updateAndRestartRuntime = useDesktop((s) => s.updateAndRestartRuntime);
	const restartRuntime = useDesktop((s) => s.restartRuntime);
	const active = useActiveConnection();
	const runningCount = useApp((s) => s.sessions.filter((session) => session.running).length);
	const [confirmRestart, setConfirmRestart] = useState(false);
	const [confirmUpdate, setConfirmUpdate] = useState(false);

	const isRemote = active?.kind === "wsl" || active?.kind === "ssh";
	const status = runtime?.status;
	const busy = installBusy(install);

	// Hide while actively restarting/stopping (handled by the unified maintenance banner).
	if (install?.phase === "restarting" || install?.phase === "stopping") return null;
	if (!isRemote || (status !== "update_available" && status !== "restart_required" && !busy)) return null;

	const name = active?.label ?? "";
	const targetVersion =
		runtime?.installedVersion && status === "restart_required"
			? runtime.installedVersion
			: (runtime?.available?.version ?? "");

	const handleUpdateClick = () => {
		if (runningCount > 0) {
			setConfirmUpdate(true);
		} else {
			void updateAndRestartRuntime();
		}
	};

	const handleRestartClick = () => {
		if (runningCount > 0) {
			setConfirmRestart(true);
		} else {
			void restartRuntime();
		}
	};

	return (
		<div className="window-offline-banner">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b bg-muted/60 px-4 py-1.5 text-sm">
				<span className="min-w-0 flex-1">
					{status === "restart_required"
						? t("runtime.installedRestart", { name, version: targetVersion })
						: t("runtime.updateAvailable", {
								name,
								current: runtime?.remoteVersion ?? "?",
								version: targetVersion,
							})}
				</span>
				{install && busy && (
					<span className="w-56">
						<InstallProgress install={install} />
					</span>
				)}
				{install?.phase === "failed" && (
					<span className="text-destructive">{t("runtime.failed", { message: install.message ?? "" })}</span>
				)}
				{status === "restart_required" ? (
					<Button size="xs" variant="outline" disabled={busy} onClick={handleRestartClick}>
						<RotateCw />
						{t("runtime.restart")}
					</Button>
				) : (
					<Button size="xs" variant="outline" disabled={busy} onClick={handleUpdateClick}>
						<Download />
						{runningCount > 0 ? t("runtime.update") : t("runtime.updateAndRestart")}
					</Button>
				)}
			</div>
			<RestartServiceDialog open={confirmRestart} onOpenChange={setConfirmRestart} />
			<UpdateServiceDialog open={confirmUpdate} onOpenChange={setConfirmUpdate} version={targetVersion} />
		</div>
	);
}

/** Shown when tasks are running and the user clicks Update: lets them pre-install safely or update & restart immediately. */
export function UpdateServiceDialog({
	open,
	onOpenChange,
	version,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	version: string;
}) {
	const { t } = useTranslation();
	const installRuntime = useDesktop((s) => s.installRuntime);
	const updateAndRestartRuntime = useDesktop((s) => s.updateAndRestartRuntime);
	const name = useActiveConnection()?.label ?? "";
	const runningCount = useApp((s) => s.sessions.filter((session) => session.running).length);

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>{t("runtime.updateDialogTitle", { name, version })}</DialogTitle>
					<DialogDescription>
						{t("runtime.updateDialogRunning", { count: Math.max(1, runningCount) })}
					</DialogDescription>
				</DialogHeader>
				<DialogFooter className="flex-wrap gap-2">
					<Button variant="ghost" onClick={() => onOpenChange(false)}>
						{t("common.cancel")}
					</Button>
					<Button
						variant="outline"
						onClick={() => {
							onOpenChange(false);
							void installRuntime();
						}}
					>
						<Download />
						{t("runtime.installOnly")}
					</Button>
					<Button
						variant="destructive"
						onClick={() => {
							onOpenChange(false);
							void updateAndRestartRuntime();
						}}
					>
						<RotateCw />
						{t("runtime.updateAndRestart")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/** Confirms restarting the active remote's service, naming how many running tasks it interrupts. */
export function RestartServiceDialog({
	open,
	onOpenChange,
	stop = false,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	stop?: boolean;
}) {
	const { t } = useTranslation();
	const action = useDesktop((s) => (stop ? s.stopRuntime : s.restartRuntime));
	const name = useActiveConnection()?.label ?? "";
	const runningCount = useApp((s) => s.sessions.filter((session) => session.running).length);
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>{t(stop ? "runtime.stopTitle" : "runtime.restartTitle", { name })}</DialogTitle>
					<DialogDescription>
						{runningCount > 0
							? t(stop ? "runtime.stopRunning" : "runtime.restartRunning", { count: runningCount })
							: t(stop ? "runtime.stopIdle" : "runtime.restartIdle")}
					</DialogDescription>
				</DialogHeader>
				<DialogFooter>
					<Button variant="ghost" onClick={() => onOpenChange(false)}>
						{t("common.cancel")}
					</Button>
					<Button
						variant={runningCount > 0 ? "destructive" : "default"}
						onClick={() => {
							onOpenChange(false);
							void action();
						}}
					>
						{t(stop ? "runtime.stop" : "runtime.restart")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
