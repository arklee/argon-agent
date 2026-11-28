import type { DesktopSshHost } from "@argon/shared";
import { LoaderCircle, Server } from "lucide-react";
import { useEffect, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useDesktop } from "@/stores/desktop";

function hostDetail(host: DesktopSshHost): string | undefined {
	if (!host.hostname && !host.user) return undefined;
	const port = host.port && host.port !== 22 ? `:${host.port}` : "";
	return `${host.user ? `${host.user}@` : ""}${host.hostname ?? host.alias}${port}`;
}

/**
 * SSH environments come from the user's own SSH config (decisions D25): Argon lists its Host aliases,
 * never asks for passwords or keys, and leaves host-key confirmation to a terminal.
 */
export function SshConnectionsDialog() {
	const { t } = useTranslation();
	const { manageOpen, connections, activeId, sshHosts, addSsh, remove, switchTo } = useDesktop();
	const [hosts, setHosts] = useState<DesktopSshHost[] | undefined>();
	const [busy, setBusy] = useState<string | undefined>();

	useEffect(() => {
		if (!manageOpen || useDesktop.getState().wslAvailable) return;
		setHosts(undefined);
		void sshHosts().then(setHosts, () => setHosts([]));
	}, [manageOpen, sshHosts]);

	const connectionFor = (alias: string) => connections.find((c) => c.kind === "ssh" && c.alias === alias);
	const run = async (key: string, action: () => Promise<unknown>) => {
		setBusy(key);
		try {
			await action();
			setHosts(await sshHosts());
		} finally {
			setBusy(undefined);
		}
	};

	return (
		<Dialog
			open={manageOpen && !useDesktop.getState().wslAvailable}
			onOpenChange={(open) => useDesktop.setState({ manageOpen: open })}
		>
			<DialogContent className="sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>{t("environments.ssh.title")}</DialogTitle>
					<DialogDescription>
						<Trans
							t={t}
							i18nKey="environments.ssh.description"
							components={{ code: <code className="rounded bg-muted px-1 text-xs" /> }}
						/>
					</DialogDescription>
				</DialogHeader>
				{hosts === undefined ? (
					<div className="flex justify-center py-6">
						<LoaderCircle className="size-4 animate-spin text-muted-foreground" />
					</div>
				) : hosts.length === 0 ? (
					<p className="py-4 text-sm text-muted-foreground">
						<Trans
							t={t}
							i18nKey="environments.ssh.empty"
							components={{ code: <code className="rounded bg-muted px-1 text-xs" /> }}
						/>
					</p>
				) : (
					<ul className="-mx-2 max-h-80 divide-y overflow-y-auto">
						{hosts.map((host) => {
							const connection = connectionFor(host.alias);
							const active = connection?.id === activeId;
							const detail = hostDetail(host);
							return (
								<li key={host.alias} className="flex items-center gap-3 px-2 py-2">
									<Server className="size-4 shrink-0 text-muted-foreground" />
									<div className="min-w-0 flex-1">
										<div className="truncate text-sm font-medium">{host.alias}</div>
										{detail && <div className="truncate text-xs text-muted-foreground">{detail}</div>}
									</div>
									{busy === host.alias && <LoaderCircle className="size-3.5 animate-spin text-muted-foreground" />}
									{connection ? (
										<>
											<Button
												variant="ghost"
												size="sm"
												disabled={busy !== undefined || active}
												title={active ? t("environments.ssh.removeActive") : undefined}
												onClick={() => void run(host.alias, () => remove(connection.id))}
											>
												{t("environments.ssh.remove")}
											</Button>
											<Button
												size="sm"
												disabled={busy !== undefined || active}
												onClick={() => void switchTo(connection.id)}
											>
												{active ? t("environments.ssh.current") : t("environments.ssh.open")}
											</Button>
										</>
									) : (
										<Button
											variant="outline"
											size="sm"
											disabled={busy !== undefined}
											onClick={() => void run(host.alias, () => addSsh(host.alias))}
										>
											{t("environments.ssh.add")}
										</Button>
									)}
								</li>
							);
						})}
					</ul>
				)}
			</DialogContent>
		</Dialog>
	);
}
