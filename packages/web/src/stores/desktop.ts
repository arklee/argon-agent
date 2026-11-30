/**
 * Environments the desktop shell offers (local, SSH, later WSL), read through the preload bridge.
 * Switching reloads the whole page onto the other environment (docs/remote.md "切换环境"), so this
 * store only describes the current window; nothing here survives a switch. In a plain browser the
 * bridge is absent and `available` stays false.
 */

import type {
	DesktopConnection,
	DesktopIdentityChange,
	DesktopInstallState,
	DesktopLinkState,
	DesktopReleaseSource,
	DesktopRuntimeInfo,
	DesktopSshHost,
	DesktopUpdateState,
	DesktopWslDistribution,
	WslTarget,
} from "@argon/shared";
import { toast } from "sonner";
import { create } from "zustand";
import { useApp } from "@/stores/app";

interface DesktopState {
	available: boolean;
	/** The shell can list and add SSH connections (not on Windows in 3.2). */
	sshAvailable: boolean;
	wslAvailable: boolean;
	updatesAvailable: boolean;
	update?: DesktopUpdateState;
	checkUpdates(): Promise<void>;
	downloadUpdate(): Promise<void>;
	openUpdateInstaller(): Promise<void>;
	revealUpdateInstaller(): Promise<void>;
	setUpdatePreferences(patch: { autoCheck?: boolean; source?: DesktopReleaseSource }): Promise<void>;
	wslDistributions(): Promise<DesktopWslDistribution[]>;
	wslUsers(distro: string): Promise<{ users: string[]; defaultUser: string }>;
	addWsl(target: WslTarget): Promise<void>;
	stopRuntime(): Promise<void>;
	connections: DesktopConnection[];
	activeId?: string;
	link?: DesktopLinkState;
	identityChange?: DesktopIdentityChange;
	runtime?: DesktopRuntimeInfo;
	/** Latest install / restart progress of the active connection. */
	install?: DesktopInstallState;
	switching?: string;
	manageOpen: boolean;
	switchTo(id: string): Promise<void>;
	refresh(): Promise<void>;
	sshHosts(): Promise<DesktopSshHost[]>;
	addSsh(alias: string): Promise<DesktopConnection | undefined>;
	remove(id: string): Promise<void>;
	confirmIdentity(): Promise<void>;
	installRuntime(): Promise<boolean>;
	restartRuntime(): Promise<void>;
	/**
	 * Pick a project folder via the host OS dialog when running on desktop in the local environment.
	 * Returns `undefined` when unavailable (browser or remote environment) so callers fall back to the
	 * in-app folder browser, or `null` when the user canceled the native dialog.
	 */
	pickLocalDirectory(defaultPath?: string): Promise<string | null | undefined>;
}

const desktopBridge = typeof window === "undefined" ? undefined : window.argonDesktop;
const bridge = desktopBridge?.connections;
const updatesBridge = desktopBridge?.updates;

function errorText(error: unknown): string {
	return error instanceof Error
		? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "")
		: String(error);
}

export const useDesktop = create<DesktopState>((set, get) => ({
	available: bridge !== undefined,
	sshAvailable: bridge?.sshHosts !== undefined && bridge.addSsh !== undefined,
	wslAvailable: bridge?.wslDistributions !== undefined,
	updatesAvailable: updatesBridge !== undefined,
	async checkUpdates() {
		if (!updatesBridge) return;
		try {
			const update = await updatesBridge.check();
			set({ update });
		} catch (error) {
			toast.error(errorText(error));
		}
	},
	async downloadUpdate() {
		if (!updatesBridge) return;
		try {
			const update = await updatesBridge.download();
			set({ update });
		} catch (error) {
			toast.error(errorText(error));
		}
	},
	async openUpdateInstaller() {
		if (!updatesBridge) return;
		try {
			await updatesBridge.openInstaller();
		} catch (error) {
			toast.error(errorText(error));
		}
	},
	async revealUpdateInstaller() {
		if (!updatesBridge) return;
		try {
			await updatesBridge.revealInstaller();
		} catch (error) {
			toast.error(errorText(error));
		}
	},
	async setUpdatePreferences(patch) {
		if (!updatesBridge) return;
		try {
			const update = await updatesBridge.setPreferences(patch);
			set({ update });
		} catch (error) {
			toast.error(errorText(error));
		}
	},
	wslDistributions: async () => (await bridge?.wslDistributions?.()) ?? [],
	wslUsers: async (distro) => (await bridge?.wslUsers?.(distro)) ?? { users: [], defaultUser: "" },
	async addWsl(target) {
		await bridge?.addWsl?.(target);
		await get().refresh();
	},
	async stopRuntime() {
		const id = get().activeId;
		if (!id || !bridge?.stopRuntime) return;
		try {
			await bridge.stopRuntime(id);
		} catch (error) {
			toast.error(errorText(error));
		}
	},
	connections: [],
	manageOpen: false,
	async switchTo(id) {
		if (!bridge || get().switching || id === get().activeId) return;
		set({ switching: id });
		try {
			// The window reloads onto the new environment; this page is discarded.
			await bridge.switchTo(id);
		} catch (error) {
			toast.error(errorText(error));
		} finally {
			set({ switching: undefined });
		}
	},
	async refresh() {
		if (!bridge) return;
		const { activeId, connections, link, identityChange, runtime } = await bridge.list();
		set((s) => ({
			activeId,
			connections,
			link: s.link ?? link,
			identityChange,
			runtime,
			install: s.install ?? runtime?.install,
		}));
	},
	async sshHosts() {
		return (await bridge?.sshHosts?.()) ?? [];
	},
	async addSsh(alias) {
		try {
			const added = await bridge?.addSsh?.(alias);
			await get().refresh();
			return added;
		} catch (error) {
			toast.error(errorText(error));
			return undefined;
		}
	},
	async remove(id) {
		try {
			await bridge?.remove?.(id);
			await get().refresh();
		} catch (error) {
			toast.error(errorText(error));
		}
	},
	async installRuntime() {
		const id = get().activeId;
		if (!id || !bridge?.installRuntime) return false;
		try {
			await bridge.installRuntime(id);
			await get().refresh();
			return true;
		} catch (error) {
			toast.error(errorText(error));
			return false;
		}
	},
	async restartRuntime() {
		const id = get().activeId;
		if (!id || !bridge?.restartRuntime) return;
		set({ install: { connectionId: id, phase: "restarting" } });
		try {
			// Stops the remote service, waits for it to exit, then the window reloads onto the new version.
			await bridge.restartRuntime(id);
		} catch (error) {
			set({ install: { connectionId: id, phase: "failed", message: errorText(error) } });
		}
	},
	async confirmIdentity() {
		const id = get().activeId;
		if (!id) return;
		try {
			// Reloads the window onto the accepted identity.
			await bridge?.confirmIdentity?.(id);
		} catch (error) {
			toast.error(errorText(error));
		}
	},
	async pickLocalDirectory(defaultPath) {
		if (!desktopBridge?.pickDirectory) return undefined;
		let { activeId } = get();
		if (!activeId && bridge) {
			await get()
				.refresh()
				.catch(() => undefined);
			activeId = get().activeId;
		}
		if (bridge && activeId !== "local") return undefined;
		try {
			return await desktopBridge.pickDirectory(defaultPath);
		} catch (error) {
			toast.error(errorText(error));
			return null;
		}
	},
}));

export function useActiveConnection(): DesktopConnection | undefined {
	return useDesktop((s) => s.connections.find((connection) => connection.id === s.activeId));
}

/** The active environment's name when it is another machine (not "local"); undefined on this computer or in a browser. */
export function useRemoteEnvironmentName(): string | undefined {
	const remote = useActiveConnection();
	const environmentName = useApp((s) => s.environment?.name);
	return remote && remote.kind !== "local"
		? remote.kind === "wsl"
			? remote.label
			: (environmentName ?? remote.label)
		: undefined;
}

if (bridge) {
	useDesktop
		.getState()
		.refresh()
		.catch((error) => console.error("Could not list desktop connections", error));
	bridge.onLinkState((link) => {
		const { activeId } = useDesktop.getState();
		if (activeId && link.connectionId !== activeId) return;
		useDesktop.setState({ link });
		// A failure may come with a pending identity change; fetch it.
		if (link.state === "lost" && link.failure === "identity_changed") void useDesktop.getState().refresh();
	});
	bridge.onInstallState?.((install) => {
		const { activeId } = useDesktop.getState();
		if (activeId && install.connectionId !== activeId) return;
		useDesktop.setState({ install });
		if (install.phase === "done") void useDesktop.getState().refresh();
	});
}

if (updatesBridge) {
	updatesBridge
		.get()
		.then((update) => useDesktop.setState({ update }))
		.catch((error) => console.error("Could not load desktop update state", error));
	updatesBridge.onState((update) => useDesktop.setState({ update }));
}
