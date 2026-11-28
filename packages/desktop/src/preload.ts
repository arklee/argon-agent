import type { ArgonDesktopBridge, DesktopInstallState, DesktopLinkState } from "@argon/shared";
import { contextBridge, ipcRenderer } from "electron";

// Narrow shell bridge: presentation hints and main-owned environment selection only.
const bridge: ArgonDesktopBridge = {
	setTheme: (theme: unknown) => ipcRenderer.send("argon:set-theme", theme),
	connections: {
		...(process.platform !== "win32"
			? {
					sshHosts: () => ipcRenderer.invoke("argon:connections:ssh-hosts"),
					addSsh: async (alias: string) => {
						if (typeof alias !== "string") throw new TypeError("SSH alias must be a string");
						return ipcRenderer.invoke("argon:connections:add-ssh", alias);
					},
				}
			: {
					wslDistributions: () => ipcRenderer.invoke("argon:connections:wsl-distributions"),
					wslUsers: (distro: string) => ipcRenderer.invoke("argon:connections:wsl-users", distro),
					addWsl: (target: import("@argon/shared").WslTarget) =>
						ipcRenderer.invoke("argon:connections:add-wsl", target),
				}),
		remove: async (id) => {
			if (typeof id !== "string") throw new TypeError("Connection id must be a string");
			await ipcRenderer.invoke("argon:connections:remove", id);
		},
		confirmIdentity: async (id) => {
			if (typeof id !== "string") throw new TypeError("Connection id must be a string");
			await ipcRenderer.invoke("argon:connections:confirm-identity", id);
		},
		installRuntime: async (id) => {
			if (typeof id !== "string") throw new TypeError("Connection id must be a string");
			await ipcRenderer.invoke("argon:connections:install", id);
		},
		stopRuntime: async (id) => {
			if (typeof id !== "string") throw new TypeError("Connection id must be a string");
			await ipcRenderer.invoke("argon:connections:stop", id);
		},
		restartRuntime: async (id) => {
			if (typeof id !== "string") throw new TypeError("Connection id must be a string");
			await ipcRenderer.invoke("argon:connections:restart", id);
		},
		onInstallState: (listener) => {
			if (typeof listener !== "function") throw new TypeError("Listener must be a function");
			const handler = (_event: Electron.IpcRendererEvent, state: DesktopInstallState) => listener(state);
			ipcRenderer.on("argon:connections:install-state", handler);
			return () => ipcRenderer.removeListener("argon:connections:install-state", handler);
		},
		list: () => ipcRenderer.invoke("argon:connections:list"),
		switchTo: async (id) => {
			if (typeof id !== "string") throw new TypeError("Connection id must be a string");
			await ipcRenderer.invoke("argon:connections:switch", id);
		},
		onLinkState: (listener) => {
			if (typeof listener !== "function") throw new TypeError("Listener must be a function");
			const handler = (_event: Electron.IpcRendererEvent, state: DesktopLinkState) => listener(state);
			ipcRenderer.on("argon:connections:link-state", handler);
			return () => ipcRenderer.removeListener("argon:connections:link-state", handler);
		},
	},
};
contextBridge.exposeInMainWorld("argonDesktop", bridge);
