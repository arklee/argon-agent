import type {
	ArgonDesktopBridge,
	CreateSshHostInput,
	DesktopInstallState,
	DesktopLinkState,
	DesktopSshPrompt,
	DesktopSshPromptReply,
	DesktopUpdateState,
	DesktopWindowState,
} from "@argon/shared";
import { contextBridge, ipcRenderer } from "electron";

// Narrow shell bridge: presentation hints and main-owned environment selection only.
const bridge: ArgonDesktopBridge = {
	setTheme: (theme: unknown) => ipcRenderer.send("argon:set-theme", theme),
	pickDirectory: (defaultPath?: string) => {
		if (defaultPath !== undefined && typeof defaultPath !== "string")
			throw new TypeError("defaultPath must be a string");
		return ipcRenderer.invoke("argon:pick-directory", defaultPath);
	},
	openPath: (path: string) => {
		if (typeof path !== "string" || !path) throw new TypeError("path must be a non-empty string");
		return ipcRenderer.invoke("argon:open-path", path);
	},
	showItemInFolder: (path: string) => {
		if (typeof path !== "string" || !path) throw new TypeError("path must be a non-empty string");
		return ipcRenderer.invoke("argon:show-item-in-folder", path);
	},
	trashItem: (path: string) => {
		if (typeof path !== "string" || !path) throw new TypeError("path must be a non-empty string");
		return ipcRenderer.invoke("argon:trash-item", path);
	},
	...(process.platform === "linux"
		? {
				window: {
					get: () => ipcRenderer.invoke("argon:window:get"),
					setPreferences: (patch: { systemTitleBar?: boolean; keepInBackground?: boolean | null }) => {
						if (
							!patch ||
							typeof patch !== "object" ||
							Array.isArray(patch) ||
							Object.keys(patch).some((key) => !["systemTitleBar", "keepInBackground"].includes(key)) ||
							(patch.systemTitleBar !== undefined && typeof patch.systemTitleBar !== "boolean") ||
							(patch.keepInBackground !== undefined &&
								patch.keepInBackground !== null &&
								typeof patch.keepInBackground !== "boolean")
						)
							throw new TypeError("Invalid window preferences");
						return ipcRenderer.invoke("argon:window:set-preferences", patch);
					},
					minimize: () => {
						void ipcRenderer.invoke("argon:window:minimize");
					},
					toggleMaximize: () => {
						void ipcRenderer.invoke("argon:window:toggle-maximize");
					},
					close: () => {
						void ipcRenderer.invoke("argon:window:close");
					},
					onState: (listener: (state: DesktopWindowState) => void) => {
						if (typeof listener !== "function") throw new TypeError("Listener must be a function");
						const handler = (_event: Electron.IpcRendererEvent, state: DesktopWindowState) => listener(state);
						ipcRenderer.on("argon:window:state", handler);
						return () => ipcRenderer.removeListener("argon:window:state", handler);
					},
				},
			}
		: {}),
	updates: {
		get: () => ipcRenderer.invoke("argon:updates:get"),
		setPreferences: (patch) => ipcRenderer.invoke("argon:updates:set-preferences", patch),
		check: () => ipcRenderer.invoke("argon:updates:check"),
		download: () => ipcRenderer.invoke("argon:updates:download"),
		installAndRestart: () => ipcRenderer.invoke("argon:updates:install-and-restart"),
		openInstaller: () => ipcRenderer.invoke("argon:updates:open"),
		revealInstaller: () => ipcRenderer.invoke("argon:updates:reveal"),
		onState: (listener) => {
			if (typeof listener !== "function") throw new TypeError("Listener must be a function");
			const handler = (_event: Electron.IpcRendererEvent, state: DesktopUpdateState) => listener(state);
			ipcRenderer.on("argon:updates:state", handler);
			return () => ipcRenderer.removeListener("argon:updates:state", handler);
		},
	},
	connections: {
		...(process.platform !== "win32"
			? {
					sshHosts: () => ipcRenderer.invoke("argon:connections:ssh-hosts"),
					addSsh: async (alias: string) => {
						if (typeof alias !== "string") throw new TypeError("SSH alias must be a string");
						return ipcRenderer.invoke("argon:connections:add-ssh", alias);
					},
					previewSshCommand: async (spec: string, alias?: string) => {
						if (typeof spec !== "string") throw new TypeError("SSH spec must be a string");
						if (alias !== undefined && typeof alias !== "string") throw new TypeError("SSH alias must be a string");
						return ipcRenderer.invoke("argon:connections:ssh-preview", spec, alias);
					},
					createSshHost: async (input: CreateSshHostInput) => {
						if (!input || typeof input !== "object" || typeof input.spec !== "string")
							throw new TypeError("Invalid SSH host input");
						return ipcRenderer.invoke("argon:connections:ssh-create", {
							spec: input.spec,
							...(typeof input.alias === "string" ? { alias: input.alias } : {}),
							...(typeof input.overwriteExisting === "boolean" ? { overwriteExisting: input.overwriteExisting } : {}),
						});
					},
					respondSshPrompt: async (id: string, reply: DesktopSshPromptReply) => {
						if (typeof id !== "string" || !reply || typeof reply !== "object" || typeof reply.accept !== "boolean")
							throw new TypeError("Invalid SSH prompt reply");
						await ipcRenderer.invoke("argon:connections:ssh-prompt-respond", id, reply);
					},
					onSshPrompt: (listener: (prompt: DesktopSshPrompt | undefined) => void) => {
						if (typeof listener !== "function") throw new TypeError("Listener must be a function");
						const handler = (_event: Electron.IpcRendererEvent, prompt: DesktopSshPrompt | undefined) =>
							listener(prompt);
						ipcRenderer.on("argon:connections:ssh-prompt", handler);
						return () => ipcRenderer.removeListener("argon:connections:ssh-prompt", handler);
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
		retry: async (id) => {
			if (typeof id !== "string") throw new TypeError("Connection id must be a string");
			await ipcRenderer.invoke("argon:connections:retry", id);
		},
		refreshRuntime: async () => {
			await ipcRenderer.invoke("argon:connections:refresh-runtime");
		},
		installRuntime: async (id) => {
			if (typeof id !== "string") throw new TypeError("Connection id must be a string");
			await ipcRenderer.invoke("argon:connections:install", id);
		},
		fix: async (id, remedy, consent) => {
			await ipcRenderer.invoke("argon:connections:fix", id, remedy, consent);
		},
		remoteLog: async (id) => ipcRenderer.invoke("argon:connections:remote-log", id),
		onRemoteStatus: (listener) => {
			if (typeof listener !== "function") throw new TypeError("Listener must be a function");
			const handler = (_event: Electron.IpcRendererEvent, status: import("@argon/shared").DesktopRemoteStatus) =>
				listener(status);
			ipcRenderer.on("argon:connections:remote-status", handler);
			return () => ipcRenderer.removeListener("argon:connections:remote-status", handler);
		},
		updateAndRestartRuntime: async (id) => {
			if (typeof id !== "string") throw new TypeError("Connection id must be a string");
			await ipcRenderer.invoke("argon:connections:update-and-restart", id);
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
