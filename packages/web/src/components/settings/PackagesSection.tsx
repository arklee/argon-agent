import type {
	GlobalPackageInfo,
	MethodParams,
	PackageManagerInfo,
	PackageOperation,
	PackagesStatus,
} from "@argon/shared";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { DownloadProgress } from "@/components/settings/parts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getClient, useApp } from "@/stores/app";

type Action = MethodParams<"packages.change">["action"];

export interface Packages {
	/** The backend declares "packages.manage". Without it, only extension switches are shown. */
	supported: boolean;
	status?: PackagesStatus;
	error?: string;
	busy: boolean;
	change(action: Action, source: string): Promise<boolean>;
	refresh(): void;
}

/** Every path and command belongs to the currently connected backend, including SSH and WSL. */
export function usePackages(): Packages {
	const connection = useApp((s) => s.connection);
	const [status, setStatus] = useState<PackagesStatus>();
	const [error, setError] = useState<string>();
	const [submitting, setSubmitting] = useState(false);
	const [revision, setRevision] = useState(0);
	const generation = useRef(0);
	const retry = useRef<MethodParams<"packages.change"> | undefined>(undefined);
	const supported = connection?.status === "connected" && getClient().hasCapability("packages.manage");

	// biome-ignore lint/correctness/useExhaustiveDependencies: Re-read on explicit refresh and environment reconnect.
	useEffect(() => {
		const current = ++generation.current;
		setStatus(undefined);
		setError(undefined);
		setSubmitting(false);
		if (!supported) return;
		const client = getClient();
		let sequence = 0;
		const refresh = async () => {
			const request = ++sequence;
			try {
				const next = await client.request("packages.list", {});
				if (current !== generation.current || request !== sequence) return;
				setStatus(next);
				setError(undefined);
			} catch (error) {
				if (current === generation.current && request === sequence) setError(String(error));
			}
		};
		void refresh();
		// The backend announces every progress step and the end of an operation.
		const unsubscribe = client.onGlobalEvent((event) => {
			if (event.type === "packages_changed") void refresh();
		});
		return () => {
			generation.current++;
			unsubscribe();
		};
	}, [connection, supported, revision]);

	const change = async (action: Action, source: string) => {
		const client = getClient();
		const current = generation.current;
		// Keep the ID on ambiguous transport errors so a retry cannot run the same mutation twice.
		const previous = retry.current;
		const params =
			previous?.action === action && previous.source === source
				? previous
				: { requestId: crypto.randomUUID(), action, source };
		retry.current = params;
		setSubmitting(true);
		setError(undefined);
		try {
			const operation = await client.request("packages.change", params);
			if (current !== generation.current) return false;
			retry.current = undefined;
			setStatus((previous) => (previous ? { ...previous, operation } : previous));
			return true;
		} catch (error) {
			if (current === generation.current) {
				setError(String(error));
				// A definitive backend rejection is safe to retry as a new operation.
				const code = typeof error === "object" && error && "code" in error ? String(error.code) : "";
				if (!["disconnected", "timeout"].includes(code)) retry.current = undefined;
			}
			return false;
		} finally {
			if (current === generation.current) setSubmitting(false);
		}
	};

	return {
		supported,
		status,
		error,
		busy: submitting || status?.operation?.state === "running",
		change,
		refresh: () => setRevision((r) => r + 1),
	};
}

/** Source input, the tools the backend has for installing, and the latest operation. */
export function InstallPackage({ packages }: { packages: Packages }) {
	const { t } = useTranslation();
	const [source, setSource] = useState("");
	const { status, busy } = packages;
	const value = source.trim();
	return (
		<div className="mb-6 space-y-2">
			<form
				className="flex gap-2"
				onSubmit={(event) => {
					event.preventDefault();
					if (!busy && status && value) void packages.change("install", value).then((ok) => ok && setSource(""));
				}}
			>
				<Input
					value={source}
					disabled={busy}
					className="h-8 font-mono text-xs"
					spellCheck={false}
					aria-label={t("settings.packages.source")}
					placeholder={t("settings.packages.placeholder")}
					onChange={(event) => setSource(event.target.value)}
					onKeyDown={(event) => {
						if (event.key === "Enter" && event.nativeEvent.isComposing) event.preventDefault();
					}}
				/>
				<Button type="submit" size="sm" disabled={busy || !status || !value}>
					{t("settings.packages.install")}
				</Button>
			</form>
			<p className="text-xs text-muted-foreground">
				{t("settings.packages.requirements")}
				{status && (
					<>
						{" "}
						{[
							managerLabel(status.packageManager, t),
							...status.tools.map((tool) =>
								t(`settings.packages.${tool.available ? "toolReady" : "toolMissing"}`, { name: tool.name }),
							),
						].join(" · ")}
					</>
				)}
			</p>
			{packages.error && (
				<p role="alert" className="text-sm text-destructive">
					{packages.error}
				</p>
			)}
			{status?.operation && <OperationCard operation={status.operation} />}
		</div>
	);
}

/** What installs npm packages on the backend, e.g. "npm" or "Bun 1.4.2 (managed by Argon)". */
function managerLabel(manager: PackageManagerInfo, t: (key: string, options?: object) => string): string {
	const name = manager.version ? `${manager.command ?? ""} ${manager.version}`.trim() : (manager.command ?? "");
	return t(`settings.packages.manager.${manager.kind}`, { name, version: manager.version ?? "" });
}

function OperationCard({ operation }: { operation: PackageOperation }) {
	const { t } = useTranslation();
	return (
		<div role="status" className="space-y-1 rounded-md bg-muted/60 p-3 text-xs">
			<div className="flex gap-1.5">
				<span className={operation.state === "failed" ? "text-destructive" : undefined}>
					{operation.state === "running" && operation.phase === "prepare"
						? t("settings.packages.preparingBun")
						: operation.phase === "reload"
							? t("settings.packages.reloading")
							: t(`settings.packages.${operation.action}_${operation.state}`)}
				</span>
				<span className="min-w-0 truncate font-mono text-muted-foreground" title={operation.source}>
					{operation.source}
				</span>
			</div>
			{operation.state === "running" && operation.phase === "prepare" && (
				<DownloadProgress received={operation.download?.received} total={operation.download?.total} />
			)}
			{operation.error && <p className="whitespace-pre-wrap break-words text-destructive">{operation.error}</p>}
			{operation.reloadError && (
				<p className="whitespace-pre-wrap break-words text-destructive">
					{t("settings.packages.reloadFailed")} {operation.reloadError}
				</p>
			)}
			{!!operation.messages.length && (
				<details>
					<summary className="cursor-pointer text-muted-foreground">{t("settings.packages.details")}</summary>
					<pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words">
						{operation.messages.join("\n")}
					</pre>
				</details>
			)}
		</div>
	);
}

/** What the package brings besides its extensions, e.g. "2 skills · 1 theme". */
function otherContents(item: GlobalPackageInfo, t: (key: string, options?: object) => string): string | undefined {
	const c = item.contents;
	if (!c) return undefined;
	const parts = (["skills", "prompts", "themes"] as const)
		.filter((key) => c[key] > 0)
		.map((key) => t(`settings.packages.contents.${key}`, { count: c[key] }));
	return parts.length ? parts.join(" · ") : undefined;
}

/** One installed package: update / uninstall it as a whole, switch its extensions one by one. */
export function PackageGroup({
	item,
	packages,
	disabled,
	children,
}: {
	item: GlobalPackageInfo;
	packages: Packages;
	disabled: boolean;
	children: ReactNode;
}) {
	const { t } = useTranslation();
	const [confirming, setConfirming] = useState(false);
	const others = otherContents(item, t);
	const empty = !children || (Array.isArray(children) && children.length === 0);
	return (
		<section className="mb-4 rounded-lg border px-4 last:mb-0">
			<div className="flex items-center gap-2 py-3">
				<div className="min-w-0 flex-1">
					<div className="flex items-center gap-2">
						<span className="truncate font-mono text-sm" title={item.source}>
							{item.source}
						</span>
						<span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground uppercase">
							{t(`settings.packages.kind.${item.kind}`)}
						</span>
					</div>
					<div className="truncate text-xs text-muted-foreground" title={item.path}>
						{item.installed ? item.path : t("settings.packages.notInstalled")}
					</div>
				</div>
				{item.kind !== "local" && (
					<Button
						variant="outline"
						size="sm"
						disabled={disabled}
						onClick={() => void packages.change("update", item.source)}
					>
						{t("settings.packages.update")}
					</Button>
				)}
				<Button variant="ghost" size="sm" disabled={disabled || confirming} onClick={() => setConfirming(true)}>
					{t(item.kind === "local" ? "settings.packages.detach" : "settings.packages.uninstall")}
				</Button>
			</div>
			{confirming && (
				<div role="alert" className="mb-3 space-y-2 rounded-md bg-muted/60 p-3">
					<p className="text-sm">
						{t(item.kind === "local" ? "settings.packages.confirmDetach" : "settings.packages.confirmUninstall", {
							source: item.source,
						})}
					</p>
					<p className="text-xs text-muted-foreground">
						{t(
							item.kind === "local" ? "settings.packages.detachDescription" : "settings.packages.uninstallDescription",
						)}
					</p>
					<div className="flex gap-2">
						<Button
							variant="destructive"
							size="sm"
							disabled={disabled}
							onClick={() => void packages.change("uninstall", item.source).then((ok) => ok && setConfirming(false))}
						>
							{t(item.kind === "local" ? "settings.packages.detach" : "settings.packages.uninstall")}
						</Button>
						<Button variant="ghost" size="sm" disabled={disabled} onClick={() => setConfirming(false)}>
							{t("settings.extensions.cancel")}
						</Button>
					</div>
				</div>
			)}
			{(!empty || others) && (
				<div className="divide-y border-t">
					{children}
					{others && (
						<p className="py-2.5 text-xs text-muted-foreground">
							{t("settings.packages.alsoProvides", { list: others })}
						</p>
					)}
				</div>
			)}
		</section>
	);
}
