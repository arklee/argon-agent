import { randomBytes } from "node:crypto";
import { accessSync, existsSync, constants as fsConstants, readFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
	CreateSshHostInput,
	DesktopConnections,
	DesktopFixConsent,
	DesktopLinkState,
	DesktopRemedy,
	DesktopRemoteStatus,
	DesktopSshPrompt,
	DesktopSshPromptReply,
	DesktopWindowState,
} from "@argon/shared";
import {
	app,
	BrowserWindow,
	dialog,
	ipcMain,
	Menu,
	nativeImage,
	nativeTheme,
	net,
	protocol,
	safeStorage,
	screen,
	session,
	shell,
	Tray,
	utilityProcess,
} from "electron";
import { configureFileLogging, createLogger } from "../../backend/src/log.ts";
import { type RunningGateway, startGateway, TargetError } from "../../backend/src/remote/gateway.ts";
import { desktopShellEnvironment } from "../../backend/src/shell-environment.ts";
import { en } from "../../web/src/i18n/locales/en.ts";
import { zhCN } from "../../web/src/i18n/locales/zh-CN.ts";
import { createConnections } from "./connections.ts";
import {
	detectTrayHost,
	type LinuxWindowPreferences,
	mergeWindowPreferences,
	readWindowPreferences,
	writeWindowPreferences,
} from "./linux-window.ts";
import { createLocalService, type LocalDecision } from "./local-service.ts";
import { registerNotifications } from "./notifications.ts";
import { registerOverlays } from "./overlays.ts";
import { syncDesktopProxy } from "./proxy.ts";
import { diagnose } from "./runtime/diagnose.ts";
import { createRuntimeManager } from "./runtime/manager.ts";
import { createPackageSource } from "./runtime/package.ts";
import { createRuntimeTransport } from "./runtime/transport.ts";
import { RUNTIME_PUBLIC_KEYS } from "./runtime-keys.ts";
import { createSsh } from "./ssh.ts";
import { createSshAskpassServer, type SshAskpassServer } from "./ssh-askpass.ts";
import { createSshSecretStore, type SshSecretStore } from "./ssh-secrets.ts";
import { createUpdateManager, type NativeAutoUpdater } from "./updater.ts";
import { displayWorkAreas, fitWindowBounds, readWindowState, trackWindowState } from "./window-state.ts";

const directory = fileURLToPath(new URL(".", import.meta.url));
const desktopLogDir = join(resolve(process.env.ARGON_HOME ?? join(homedir(), ".argon")), "logs");
configureFileLogging({ dir: desktopLogDir, filename: "desktop.log" });
const log = createLogger("desktop");
const origin = "argon://app";
const rendererUrl = !app.isPackaged ? process.env.ELECTRON_RENDERER_URL : undefined;
const token = randomBytes(32).toString("base64url");
let child: Electron.UtilityProcess | undefined;
let window: BrowserWindow | undefined;
let tray: Tray | undefined;
let linuxPreferences: LinuxWindowPreferences = {};
let trayAvailable = false;
let recreatingWindow = false;
let preferenceUpdate = Promise.resolve();
const linuxPackage = (() => {
	try {
		const value = JSON.parse(requirePackage());
		return value.argonLinuxPackage === "deb" ||
			value.argonLinuxPackage === "pacman" ||
			value.argonLinuxPackage === "appimage"
			? value.argonLinuxPackage
			: undefined;
	} catch {
		return undefined;
	}
})();
function requirePackage(): string {
	return readFileSync(join(app.getAppPath(), "package.json"), "utf8");
}
function windowState(): DesktopWindowState {
	return {
		systemTitleBar: linuxPreferences.systemTitleBar ?? true,
		keepInBackground: linuxPreferences.keepInBackground ?? trayAvailable,
		keepInBackgroundExplicit: linuxPreferences.keepInBackground !== undefined,
		trayAvailable,
		maximized: window?.isMaximized() ?? false,
	};
}
function emitWindowState(): void {
	if (window && !window.isDestroyed()) window.webContents.send("argon:window:state", windowState());
}
if (process.platform === "linux" && (process.env.XDG_SESSION_TYPE === "wayland" || process.env.WAYLAND_DISPLAY))
	app.commandLine.appendSwitch("enable-wayland-ime");
let quitRequested = false;
// Set once the user agreed to discard unsaved editor drafts (or there were none), so the renderer's beforeunload
// guard no longer blocks the quit.
let unloadConfirmed = false;
let stopUpdateChecks: (() => void) | undefined;
let quitting = false;
let installingUpdate = false;
let stopped = false;
let backendUrl: string | undefined;
let localMode: "embedded" | "service" = "embedded";
let localFailure: DesktopLinkState | undefined;
let reloadLocal = false;
let restarts = 0;
let gateway: RunningGateway | undefined;
let gatewayClosed = false;
let activeId = "local";
let link: DesktopLinkState | undefined;
let remoteStatus: DesktopRemoteStatus | undefined;
const userIntent = new Set<string>();
const attemptedIntent = new Set<string>();
const fixState = new Map<string, Partial<DesktopRemoteStatus>>();
const fixStepAt = new Map<string, number>();
let diagnosisAt = Date.now();
let switching = Promise.resolve();
let runtime: ReturnType<typeof createRuntimeManager> | undefined;
let catalog: Awaited<ReturnType<typeof createConnections>>;
let updater: Awaited<ReturnType<typeof createUpdateManager>>;
let sshAskpass: SshAskpassServer | undefined;
let sshSecrets: SshSecretStore | undefined;

function emitLink(state: DesktopLinkState): void {
	if (state.connectionId !== activeId || quitRequested) return;
	link = state;
	updateRemoteStatus();
	if (window && !window.isDestroyed()) window.webContents.send("argon:connections:link-state", state);
}
function updateRemoteStatus(): void {
	if (!runtime || !["ssh", "wsl"].includes(catalog?.connections.find((entry) => entry.id === activeId)?.kind ?? "")) {
		remoteStatus = undefined;
		return;
	}
	const info = runtime.info(activeId);
	if (link?.state === "connected" && fixState.get(activeId)?.failed)
		fixState.set(activeId, { ...fixState.get(activeId), failed: undefined });
	const next = diagnose({
		connectionId: activeId,
		link:
			link?.state === "connected"
				? "connected"
				: {
						failure: link?.state === "lost" ? link.failure : link?.lastFailure?.failure,
						reason: link?.state === "lost" ? link.reason : link?.lastFailure?.reason,
					},
		runtime: info,
		desktopVersion: app.getVersion(),
		cached: runtime.cached(activeId),
		distConfigured: !!process.env.ARGON_RUNTIME_DIST,
		...fixState.get(activeId),
	});
	if (JSON.stringify(next) !== JSON.stringify(remoteStatus)) {
		remoteStatus = next;
		const now = Date.now();
		log.info("remote diagnosis", {
			connectionId: activeId,
			issue: next.issue,
			remedy: next.remedy,
			step: next.progress?.step,
			durationMs: now - diagnosisAt,
		});
		diagnosisAt = now;
		if (window && !window.isDestroyed()) window.webContents.send("argon:connections:remote-status", next);
	}
}
function emitSshPrompt(prompt: DesktopSshPrompt | undefined): void {
	if (quitRequested) return;
	if (window && !window.isDestroyed()) window.webContents.send("argon:connections:ssh-prompt", prompt);
}
function workerPath(name: "backend" | "bridge" | "askpass"): string {
	if (!app.isPackaged) return resolve(directory, `${name}.js`);
	const base = name === "askpass" ? `${app.getAppPath()}.unpacked` : app.getAppPath();
	return resolve(base, `out/main/${name}.js`);
}
function checkSender(event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): void {
	if (!window || window.isDestroyed() || event.senderFrame !== window.webContents.mainFrame)
		throw new Error("Unauthorized connection request");
}
if (process.platform === "win32") app.setAppUserModelId("dev.argon.desktop");
function updateTrayMenu({ available, shown } = { available: false, shown: false }) {
	if (!tray || tray.isDestroyed()) return;
	const labels = (app.getLocale().startsWith("zh") ? zhCN : en).desktop.tray;
	tray.setContextMenu(
		Menu.buildFromTemplate([
			{ label: labels.show, click: focusWindow },
			{
				label: labels.reload,
				click: () => {
					focusWindow();
					void loadWindow().catch(() => console.error("Could not reload environment window"));
				},
			},
			...(available
				? [
						{
							label: labels.overlays,
							type: "checkbox" as const,
							checked: shown,
							click: () => {
								if (window && !window.isDestroyed() && !window.webContents.isDestroyed())
									window.webContents.send("argon:overlays:tray-toggle");
							},
						},
					]
				: []),
			{ type: "separator" },
			{ label: labels.quit, click: () => app.quit() },
		]),
	);
}

const notifications = registerNotifications(checkSender, focusWindow, () => window);
let overlays: ReturnType<typeof registerOverlays>;
app.on("will-quit", notifications.dispose);

ipcMain.handle("argon:window:get", (event) => {
	checkSender(event);
	return windowState();
});
ipcMain.handle("argon:window:set-preferences", (event, patch: unknown) => {
	checkSender(event);
	if (process.platform !== "linux" || !patch || typeof patch !== "object" || Array.isArray(patch))
		throw new TypeError("Invalid window preferences");
	const value = patch as Record<string, unknown>;
	if (
		Object.keys(value).some((key) => !["systemTitleBar", "keepInBackground"].includes(key)) ||
		(value.systemTitleBar !== undefined && typeof value.systemTitleBar !== "boolean") ||
		(value.keepInBackground !== undefined &&
			value.keepInBackground !== null &&
			typeof value.keepInBackground !== "boolean")
	)
		throw new TypeError("Invalid window preferences");
	const update = preferenceUpdate.then(async () => {
		const previous = linuxPreferences.systemTitleBar ?? true;
		const next = mergeWindowPreferences(
			linuxPreferences,
			value as { systemTitleBar?: boolean; keepInBackground?: boolean | null },
		);
		await writeWindowPreferences(join(app.getPath("userData"), "window-preferences.json"), next);
		linuxPreferences = next;
		emitWindowState();
		if (previous !== (next.systemTitleBar ?? true) && window && !window.isDestroyed()) {
			recreatingWindow = true;
			try {
				const old = window;
				old.close();
				old.destroy();
				await loadWindow();
			} finally {
				recreatingWindow = false;
			}
		}
		return windowState();
	});
	preferenceUpdate = update.then(
		() => {},
		() => {},
	);
	return update;
});
for (const action of ["minimize", "toggle-maximize", "close"] as const) {
	ipcMain.handle(`argon:window:${action}`, (event) => {
		checkSender(event);
		if (process.platform !== "linux" || !window) throw new Error("Window controls unavailable");
		if (action === "minimize") window.minimize();
		else if (action === "close") window.close();
		else if (window.isMaximized()) window.unmaximize();
		else window.maximize();
	});
}
ipcMain.handle("argon:connections:list", (event): DesktopConnections => {
	checkSender(event);
	const sshPrompt = sshAskpass?.currentPrompt();
	return {
		activeId,
		connections: catalog.connections,
		...(runtime && ["ssh", "wsl"].includes(catalog.connections.find((c) => c.id === activeId)?.kind ?? "")
			? { runtime: runtime.info(activeId) }
			: {}),
		...(link ? { link } : {}),
		...(remoteStatus ? { remote: remoteStatus } : {}),
		...(catalog.identityChange ? { identityChange: catalog.identityChange } : {}),
		...(sshPrompt ? { sshPrompt } : {}),
	};
});
ipcMain.handle("argon:connections:switch", (event, id: unknown) => {
	checkSender(event);
	if (typeof id !== "string" || !catalog.connections.some((entry) => entry.id === id))
		throw new Error("Unknown connection id");
	const change = switching.then(async () => {
		if (quitRequested) throw new Error("Application is quitting");
		if (id === activeId) return;
		await catalog.switchTo(id);
		userIntent.add(id);
		activeId = id;
		link = undefined;
		remoteStatus = undefined;
		// Do not await navigation: it destroys the frame awaiting this IPC reply.
		void loadWindow().catch(() => console.error("Could not load environment window"));
	});
	switching = change.catch(() => {});
	return change;
});
ipcMain.handle("argon:connections:retry", (event, id: unknown) =>
	connectionMutation(event, id, async (value) => {
		if (value !== activeId) return;
		userIntent.add(value);
		await catalog.retry(value);
		runtime?.clearInstallFailure(value);
		fixState.delete(value);
		link = undefined;
		void loadWindow().catch(() => console.error("Could not reload environment window"));
	}),
);
ipcMain.handle("argon:connections:refresh-runtime", async (event) => {
	checkSender(event);
	await runtime?.refresh();
});
ipcMain.handle("argon:connections:fix", (event, id: unknown, remedy: unknown, consent: unknown) => {
	checkSender(event);
	if (
		typeof id !== "string" ||
		!["retry", "install", "update_restart", "restart", "force_restart", "repair", "update_app"].includes(
			remedy as string,
		) ||
		!consent ||
		typeof consent !== "object"
	)
		throw new TypeError("Invalid runtime fix request");
	if (id !== activeId) throw new Error("Only the active remote connection can be fixed");
	const value = consent as Record<string, unknown>;
	if (
		Object.keys(value).some((key) => !["download", "interrupt", "force"].includes(key)) ||
		Object.values(value).some((entry) => typeof entry !== "boolean")
	)
		throw new TypeError("Invalid runtime fix consent");
	userIntent.add(id);
	return connectionMutation(event, id, async (connectionId) =>
		runtime!.fix(connectionId, remedy as DesktopRemedy, value as DesktopFixConsent),
	);
});
ipcMain.handle("argon:connections:remote-log", (event, id: unknown) => {
	checkSender(event);
	if (typeof id !== "string" || id !== activeId) throw new Error("Only the active remote connection is available");
	return catalog.remoteLog(id);
});
function connectionMutation(
	event: Electron.IpcMainInvokeEvent,
	value: unknown,
	action: (value: string) => Promise<unknown>,
) {
	checkSender(event);
	if (typeof value !== "string") throw new TypeError("Expected a string");
	const change = switching.then(() => {
		if (quitRequested) throw new Error("Application is quitting");
		return action(value);
	});
	switching = change.then(
		() => {},
		() => {},
	);
	return change;
}
if (process.platform !== "win32") {
	ipcMain.handle("argon:connections:ssh-hosts", (event) => {
		checkSender(event);
		return catalog.sshHosts();
	});
	ipcMain.handle("argon:connections:add-ssh", (event, alias: unknown) =>
		connectionMutation(event, alias, (value) => catalog.addSsh(value)),
	);
	ipcMain.handle("argon:connections:ssh-preview", (event, spec: unknown, alias: unknown) => {
		checkSender(event);
		if (typeof spec !== "string") throw new TypeError("Expected SSH spec string");
		if (alias !== undefined && typeof alias !== "string") throw new TypeError("Expected SSH alias string");
		return catalog.previewSshCommand(spec, alias);
	});
	ipcMain.handle("argon:connections:ssh-create", (event, input: unknown) => {
		checkSender(event);
		if (!input || typeof input !== "object" || typeof (input as CreateSshHostInput).spec !== "string")
			throw new TypeError("Invalid SSH host input");
		const payload = input as CreateSshHostInput;
		const change = switching.then(() => {
			if (quitRequested) throw new Error("Application is quitting");
			return catalog.createSshHost({
				spec: payload.spec,
				...(typeof payload.alias === "string" ? { alias: payload.alias } : {}),
				...(typeof payload.overwriteExisting === "boolean" ? { overwriteExisting: payload.overwriteExisting } : {}),
			});
		});
		switching = change.then(
			() => {},
			() => {},
		);
		return change;
	});
	ipcMain.handle("argon:connections:ssh-prompt-respond", (event, id: unknown, reply: unknown) => {
		checkSender(event);
		if (typeof id !== "string" || !reply || typeof reply !== "object") throw new TypeError("Invalid SSH prompt reply");
		const parsed = reply as DesktopSshPromptReply;
		if (typeof parsed.accept !== "boolean") throw new TypeError("Invalid SSH prompt reply");
		sshAskpass?.respond(
			id,
			parsed.accept
				? {
						accept: true,
						...(typeof parsed.secret === "string" ? { secret: parsed.secret } : {}),
						...(parsed.persistence === "install_key" ||
						parsed.persistence === "save_password" ||
						parsed.persistence === "none"
							? { persistence: parsed.persistence }
							: {}),
					}
				: { accept: false },
		);
	});
}
if (process.platform === "win32") {
	ipcMain.handle("argon:connections:wsl-distributions", (event) => {
		checkSender(event);
		return catalog.wslDistributions();
	});
	ipcMain.handle("argon:connections:wsl-users", (event, distro: unknown) => {
		checkSender(event);
		if (typeof distro !== "string") throw Error("Invalid WSL distribution");
		return catalog.wslUsers(distro);
	});
	ipcMain.handle("argon:connections:add-wsl", (event, target: unknown) =>
		connectionMutation(event, JSON.stringify(target), (value) => catalog.addWsl(JSON.parse(value))),
	);
}
ipcMain.handle("argon:connections:remove", (event, id: unknown) =>
	connectionMutation(event, id, (value) => catalog.remove(value)),
);
ipcMain.handle("argon:connections:confirm-identity", (event, id: unknown) =>
	connectionMutation(event, id, async (value) => {
		await catalog.confirmIdentity(value);
		link = undefined;
		// Force a new document even though this connection's URL is unchanged.
		void loadWindow().catch(() => console.error("Could not load environment window"));
	}),
);
// Installing, updating and restarting go through argon:connections:fix (docs/remote-lifecycle.md); stop is WSL's "stop service".
ipcMain.handle("argon:connections:stop", (event, id: unknown) =>
	connectionMutation(event, id, (value) => runtime!.stop(value)),
);
ipcMain.handle("argon:updates:get", (event) => {
	checkSender(event);
	return updater.get();
});
ipcMain.handle("argon:updates:set-preferences", async (event, patch: unknown) => {
	checkSender(event);
	if (!patch || typeof patch !== "object") throw new TypeError("Expected an object");
	const input = patch as { autoCheck?: unknown; source?: unknown };
	const result = await updater.setPreferences({
		...(typeof input.autoCheck === "boolean" ? { autoCheck: input.autoCheck } : {}),
		...(input.source === "github" || input.source === "cnb" ? { source: input.source } : {}),
	});
	if (input.source === "github" || input.source === "cnb") {
		void runtime?.refresh().catch(() => console.error("Runtime manifest unavailable"));
	}
	return result;
});
ipcMain.handle("argon:updates:check", (event) => {
	checkSender(event);
	return updater.check();
});
ipcMain.handle("argon:updates:download", (event) => {
	checkSender(event);
	return updater.download();
});
ipcMain.handle("argon:updates:install-and-restart", (event) => {
	checkSender(event);
	return updater.installAndRestart();
});
ipcMain.handle("argon:updates:open", (event) => {
	checkSender(event);
	return updater.openInstaller();
});
ipcMain.handle("argon:updates:reveal", (event) => {
	checkSender(event);
	return updater.revealInstaller();
});
/** Extensions the OS would run (or hand to an interpreter) instead of opening in a viewer. */
const LAUNCHABLE_EXTENSIONS = new Set([
	".app",
	".appimage",
	".bat",
	".cmd",
	".com",
	".command",
	".cpl",
	".desktop",
	".exe",
	".hta",
	".jar",
	".js",
	".jse",
	".lnk",
	".msi",
	".msp",
	".pif",
	".ps1",
	".reg",
	".scr",
	".sh",
	".url",
	".vbe",
	".vbs",
	".wsf",
	".wsh",
]);

/** Whether opening `path` with the OS default handler would execute it rather than show it. */
async function isLaunchable(path: string): Promise<boolean> {
	if (LAUNCHABLE_EXTENSIONS.has(extname(path).toLowerCase())) return true;
	if (process.platform === "win32") return false;
	const info = await stat(path);
	return info.isFile() && (info.mode & 0o111) !== 0;
}

function localPathArg(event: Electron.IpcMainInvokeEvent, targetPath: unknown): string {
	checkSender(event);
	if (activeId !== "local") throw new Error("Opening files is only available for the local environment");
	if (typeof targetPath !== "string" || !targetPath || !isAbsolute(targetPath)) throw new Error("Invalid path");
	return targetPath;
}

ipcMain.handle("argon:open-path", async (event, targetPath: unknown) => {
	const path = localPathArg(event, targetPath);
	// Never run programs or scripts from a click in the file tree: show them in the file manager instead.
	if (await isLaunchable(path)) {
		shell.showItemInFolder(path);
		return;
	}
	const error = await shell.openPath(path);
	if (error) throw new Error(error);
});

ipcMain.handle("argon:show-item-in-folder", (event, targetPath: unknown) => {
	shell.showItemInFolder(localPathArg(event, targetPath));
});

ipcMain.handle("argon:trash-item", async (event, targetPath: unknown) => {
	const path = resolve(localPathArg(event, targetPath));
	if (dirname(path) === path || path === resolve(homedir()))
		throw new Error("Cannot delete the root or home directory");
	await shell.trashItem(path);
});

ipcMain.handle("argon:pick-directory", async (event, defaultPath: unknown) => {
	checkSender(event);
	if (activeId !== "local") throw new Error("Native folder picker is only available for the local environment");
	let start: string | undefined;
	if (typeof defaultPath === "string" && defaultPath) {
		const parent = dirname(defaultPath);
		const candidate = parent !== defaultPath && existsSync(parent) ? parent : defaultPath;
		if (existsSync(candidate)) start = candidate;
	}
	const options: Electron.OpenDialogOptions = {
		properties: ["openDirectory", "createDirectory"],
		...(start ? { defaultPath: start } : {}),
	};
	const result =
		window && !window.isDestroyed()
			? await dialog.showOpenDialog(window, options)
			: await dialog.showOpenDialog(options);
	if (result.canceled || activeId !== "local") return null;
	return result.filePaths[0] ?? null;
});
let backendEnvironment: NodeJS.ProcessEnv = process.env;
let refreshHostProxy: (setting?: unknown) => Promise<unknown> = async () => {};
// Electron keys the lock on userData; the smoke run uses its own so it can run beside a real instance.
if (process.env.ARGON_DESKTOP_SMOKE) app.setPath("userData", resolve(process.env.ARGON_DESKTOP_SMOKE, "electron"));
// A second instance would start a second backend on the same ARGON_HOME (concurrent package installs, auth writes).
const primary = app.requestSingleInstanceLock();
if (!primary) app.quit();
app.on("second-instance", () => focusWindow());
const integratedChrome = process.platform === "darwin" || process.platform === "win32";
const overlayColors = () => ({
	color: "#00000000",
	symbolColor: nativeTheme.shouldUseDarkColors ? "#eeeeee" : "#202020",
	height: 47,
});
nativeTheme.on("updated", () => {
	if (process.platform === "win32" && window && !window.isDestroyed()) window.setTitleBarOverlay(overlayColors());
});
// The web theme setting drives native chrome (Windows title bar overlay, macOS menus); only our own page may set it.
ipcMain.on("argon:set-theme", (event, theme: unknown) => {
	if (!window || window.isDestroyed() || event.senderFrame !== window.webContents.mainFrame) return;
	if (theme === "system" || theme === "light" || theme === "dark") nativeTheme.themeSource = theme;
});

protocol.registerSchemesAsPrivileged([
	{ scheme: "argon", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

function external(url: string): void {
	if (["https:", "http:"].includes(new URL(url).protocol)) void shell.openExternal(url);
}

/** Brings back the existing window; only creates and loads one when there is none (reloading would drop page state). */
function focusWindow(): void {
	if (!window || window.isDestroyed()) {
		if (!quitRequested) void loadWindow().catch(() => console.error("Could not load environment window"));
		return;
	}
	if (window.isMinimized()) window.restore();
	window.show();
	window.focus();
	const currentUrl = window.webContents.getURL();
	if (
		!quitRequested &&
		(window.webContents.isCrashed() ||
			(!window.webContents.isLoadingMainFrame() && (!currentUrl || currentUrl === "about:blank")))
	) {
		void loadWindow().catch(() => console.error("Could not reload environment window"));
	}
}

let loadingWindow = Promise.resolve();
let loadRetryTimer: NodeJS.Timeout | undefined;
function scheduleWindowRetry(): void {
	if (quitRequested || loadRetryTimer) return;
	loadRetryTimer = setTimeout(() => {
		loadRetryTimer = undefined;
		if (!quitRequested) void loadWindow().catch(() => console.error("Could not reload environment window"));
	}, 1000);
}

function loadWindow(): Promise<void> {
	const next = loadingWindow.then(() => loadWindowNow());
	loadingWindow = next.catch(() => {});
	return next;
}

async function loadWindowNow(): Promise<void> {
	if (quitRequested) return;
	if (process.platform === "win32" && !backendUrl) return;
	if (activeId === "local" && localMode === "embedded" ? !backendUrl : !gateway) return;
	if (loadRetryTimer) {
		clearTimeout(loadRetryTimer);
		loadRetryTimer = undefined;
	}
	if (!window || window.isDestroyed()) {
		const statePath = join(app.getPath("userData"), "window-state.json");
		const saved = readWindowState(statePath);
		const bounds = fitWindowBounds(saved?.bounds, displayWorkAreas(screen));
		window = new BrowserWindow({
			...(integratedChrome ? { titleBarStyle: "hidden" as const } : {}),
			...(process.platform === "darwin" ? { trafficLightPosition: { x: 12, y: 17 } } : {}),
			...(process.platform === "win32" ? { titleBarOverlay: overlayColors(), autoHideMenuBar: true } : {}),
			...(process.platform === "linux"
				? { frame: linuxPreferences.systemTitleBar ?? true, autoHideMenuBar: true }
				: {}),
			...bounds,
			minWidth: Math.min(760, bounds.width),
			minHeight: Math.min(540, bounds.height),
			show: false,
			webPreferences: {
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
				preload: resolve(directory, "../preload/index.cjs"),
			},
		});
		if (saved?.maximized) window.maximize();
		trackWindowState(window, screen, app, statePath, { bounds, maximized: saved?.maximized ?? false });
		if (!process.env.ARGON_DESKTOP_SMOKE) window.show();
		window.on("close", (event) => {
			if (
				(integratedChrome || (process.platform === "linux" && (windowState().keepInBackground || recreatingWindow))) &&
				!quitRequested
			) {
				event.preventDefault();
				window?.hide();
			}
		});
		window.webContents.on("did-navigate", notifications.clear);
		window.on("maximize", emitWindowState);
		window.on("unmaximize", emitWindowState);
		// Windows logoff/shutdown skips before-quit; without this the close handler above would block it.
		window.on("session-end", () => {
			quitRequested = true;
			unloadConfirmed = true;
			app.quit();
		});
		// The renderer's beforeunload guard (unsaved editor drafts) silently cancels a close or reload in Electron;
		// ask instead. Quits are confirmed earlier, in before-quit, before the backend is stopped.
		window.webContents.on("will-prevent-unload", (event) => {
			if (unloadConfirmed || !window || window.isDestroyed()) {
				event.preventDefault();
				return;
			}
			if (discardDraftsDialog(window, true) === 0) event.preventDefault();
		});
		overlays?.attach(window);
		window.webContents.setWindowOpenHandler(({ url, frameName }) => {
			if (url === "about:blank") return overlays?.open(frameName) ?? { action: "deny" };
			external(url);
			return { action: "deny" };
		});
		window.webContents.on("will-navigate", (event, url) => {
			const target = new URL(url);
			const local = new URL(rendererUrl ?? origin);
			if (target.protocol !== local.protocol || target.host !== local.host) {
				event.preventDefault();
				external(url);
			}
		});
		window.webContents.on("render-process-gone", (_event, details) => {
			if (quitRequested || details.reason === "clean-exit") return;
			log.error("renderer process gone; reloading window", { reason: details.reason, exitCode: details.exitCode });
			scheduleWindowRetry();
		});
		window.webContents.on("did-fail-load", (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
			// -3 is ERR_ABORTED, emitted when a newer navigation supersedes an in-flight loadURL.
			if (quitRequested || !isMainFrame || errorCode === -3) return;
			log.error("main frame failed to load; retrying", { errorCode, errorDescription });
			scheduleWindowRetry();
		});
		window.webContents.on("console-message", (event) => {
			if (event.level !== "error") return;
			log.error("renderer console error", {
				message: event.message,
				source: event.sourceId || undefined,
				line: event.lineNumber || undefined,
			});
		});
	}
	const url = new URL(rendererUrl ?? `${origin}/index.html`);
	if (integratedChrome || (process.platform === "linux" && !(linuxPreferences.systemTitleBar ?? true)))
		url.searchParams.set("windowChrome", process.platform);
	// Changing only the fragment can be a same-document navigation. A remote id in the
	// query ensures switching discards all renderer state, including service → embedded.
	if (activeId !== "local") url.searchParams.set("connection", activeId);
	else if (localMode === "service") url.searchParams.set("localMode", "service");
	url.hash = new URLSearchParams(
		activeId === "local" && localMode === "embedded"
			? { token, backend: backendUrl! }
			: { token: gateway!.token, backend: gateway!.url(activeId) },
	).toString();
	await window.loadURL(url.toString());
}

function startBackend(): void {
	if (quitRequested || child || localMode !== "embedded") return;
	const worker = utilityProcess.fork(workerPath("backend"), [], {
		cwd: app.getPath("home"),
		env: {
			...backendEnvironment,
			...(app.isPackaged && existsSync(join(process.resourcesPath, "search-tools"))
				? { ARGON_BUNDLED_TOOLS: join(process.resourcesPath, "search-tools") }
				: {}),
			ARGON_DOCUMENTS_DIR: app.getPath("documents"),
			ARGON_HOST: "127.0.0.1",
			ARGON_PORT: backendUrl ? new URL(backendUrl).port : "0",
			ARGON_TOKEN: token,
			ARGON_ALLOWED_ORIGINS: rendererUrl ? new URL(rendererUrl).origin : origin,
		},
		stdio: "pipe",
	});
	child = worker;
	worker.stdout?.on("data", (data) => process.stderr.write(data));
	worker.stderr?.on("data", (data) => process.stderr.write(data));
	const startup = setTimeout(() => worker.kill(), 60_000);
	worker.on("message", (message) => {
		if (message?.type === "proxy-changed") {
			void refreshHostProxy(message.proxy);
			return;
		}
		if (message?.type !== "ready") return;
		clearTimeout(startup);
		backendUrl = message.url;
		log.info("desktop backend ready", { node: message.node });
		const shouldReload = reloadLocal && activeId === "local";
		reloadLocal = false;
		if (shouldReload) link = undefined;
		if (!window || shouldReload)
			void loadWindow().catch((error) => {
				log.error("could not load environment window", error);
				app.quit();
			});
		// Existing clients reconnect to the same address and recover via SessionMirror.
		if (process.env.ARGON_DESKTOP_SMOKE) {
			void import("./smoke.ts")
				.then(({ smoke }) =>
					smoke(
						backendUrl!,
						token,
						() => window,
						focusWindow,
						() => Boolean(tray),
					),
				)
				.then(
					() => app.quit(),
					(error) => {
						console.error(error);
						process.exitCode = 1;
						app.quit();
					},
				);
		}
	});
	worker.on("exit", (code) => {
		clearTimeout(startup);
		if (child === worker) child = undefined;
		if (quitting) {
			stopped = true;
			return;
		}
		log.error("desktop backend exited", { code, restarts: restarts + 1 });
		if (++restarts <= 3) setTimeout(startBackend, 1000);
		else {
			process.exitCode = 1;
			app.quit();
		}
	});
}

let sshCleanupDone = false;
let cleanupPromise: Promise<void> | undefined;

function prepareForQuit(): Promise<void> {
	quitRequested = true;
	overlays?.quit();
	const needsGatewayClose = Boolean(gateway && !gatewayClosed);
	const needsChildStop = Boolean(child && !stopped);
	const needsSshCleanup = Boolean((sshAskpass || catalog) && !sshCleanupDone);
	if (!needsGatewayClose && !needsChildStop && !needsSshCleanup) return Promise.resolve();
	if (cleanupPromise) return cleanupPromise;
	quitting = true;
	cleanupPromise = new Promise<void>((resolveDone) => {
		let settled = false;
		const finish = () => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			resolveDone();
		};
		const tasks: Promise<unknown>[] = [];
		if (gateway && !gatewayClosed) {
			tasks.push(
				gateway.close().then(() => {
					gatewayClosed = true;
				}),
			);
		}
		if ((sshAskpass || catalog) && !sshCleanupDone) {
			tasks.push(
				Promise.allSettled([sshAskpass?.close(), catalog?.closeAllMasters()]).then(() => {
					sshCleanupDone = true;
				}),
			);
		}
		if (child && !stopped) {
			const currentChild = child;
			tasks.push(
				new Promise<void>((resolveChild) => {
					currentChild.once("exit", () => {
						stopped = true;
						resolveChild();
					});
					currentChild.postMessage("shutdown");
				}),
			);
		}
		const timeout = setTimeout(() => {
			child?.kill();
			gatewayClosed = true;
			sshCleanupDone = true;
			stopped = true;
			finish();
		}, 10_000);
		timeout.unref();
		void Promise.allSettled(tasks).then(finish);
	});
	return cleanupPromise;
}

function isMacReadOnlyLocation(): boolean {
	if (process.platform !== "darwin" || !app.isPackaged) return false;
	const exePath = app.getPath("exe");
	if (exePath.includes("/AppTranslocation/")) return true;
	const bundlePath = resolve(exePath, "../../..");
	if (bundlePath.startsWith("/Volumes/")) return true;
	try {
		accessSync(bundlePath, fsConstants.W_OK);
		return false;
	} catch {
		return true;
	}
}

async function createNativeAutoUpdater(): Promise<NativeAutoUpdater | undefined> {
	if (!app.isPackaged || process.env.ARGON_DESKTOP_SMOKE) return undefined;
	if (
		process.platform !== "darwin" &&
		process.platform !== "win32" &&
		!(process.platform === "linux" && linuxPackage === "appimage" && process.env.APPIMAGE)
	)
		return undefined;
	try {
		const mod = await import("electron-updater");
		const { autoUpdater } = mod.default ?? mod;
		autoUpdater.autoDownload = false;
		autoUpdater.autoInstallOnAppQuit = true;
		autoUpdater.autoRunAppAfterInstall = true;
		autoUpdater.logger = {
			info: (message: unknown) => log.info("auto-updater", { message: String(message) }),
			warn: (message: unknown) => log.warn("auto-updater", { message: String(message) }),
			error: (message: unknown) => log.error("auto-updater", { message: String(message) }),
			debug: () => {},
		};
		return {
			setFeedUrl(url: string) {
				autoUpdater.setFeedURL({ provider: "generic", url });
			},
			async checkForUpdates() {
				await refreshHostProxy();
				await autoUpdater.checkForUpdates();
			},
			async downloadUpdate(onProgress) {
				await refreshHostProxy();
				const onDownloadProgress = (progress: { transferred: number; total: number }) => {
					onProgress(progress.transferred, progress.total);
				};
				autoUpdater.on("download-progress", onDownloadProgress);
				try {
					await autoUpdater.downloadUpdate();
				} finally {
					autoUpdater.removeListener("download-progress", onDownloadProgress);
				}
			},
			async quitAndInstall() {
				installingUpdate = true;
				await prepareForQuit();
				if (window && !window.isDestroyed()) window.destroy();
				autoUpdater.quitAndInstall(true, true);
			},
		};
	} catch (error) {
		log.warn("native auto-updater unavailable; falling back to manual installer downloads", error);
		return undefined;
	}
}

function discardDraftsDialog(target: BrowserWindow, sync: true): number;
function discardDraftsDialog(target: BrowserWindow, sync: false): Promise<number>;
function discardDraftsDialog(target: BrowserWindow, sync: boolean): number | Promise<number> {
	const labels = (app.getLocale().startsWith("zh") ? zhCN : en).desktop.unsavedDrafts;
	const options = {
		type: "warning" as const,
		message: labels.message,
		detail: labels.detail,
		buttons: [labels.discard, labels.cancel],
		defaultId: 1,
		cancelId: 1,
	};
	return sync
		? dialog.showMessageBoxSync(target, options)
		: dialog.showMessageBox(target, options).then((result) => result.response);
}

/** Asks before a quit would drop unsaved editor drafts; resolves true when the quit may go on. */
async function confirmQuitWithDrafts(): Promise<boolean> {
	const target = window;
	if (!target || target.isDestroyed()) return true;
	const dirty = await Promise.race([
		target.webContents
			.executeJavaScript("Boolean(window.__argonHasUnsavedDrafts?.())", true)
			.then((value) => value === true)
			.catch(() => false),
		new Promise<boolean>((resolveTimeout) => setTimeout(() => resolveTimeout(false), 1000)),
	]);
	if (!dirty || target.isDestroyed()) return true;
	if (!target.isVisible()) target.show();
	target.focus();
	return (await discardDraftsDialog(target, false)) === 0;
}

let confirmingQuit = false;
app.on("before-quit", (event) => {
	if (!unloadConfirmed) {
		event.preventDefault();
		if (confirmingQuit) return;
		confirmingQuit = true;
		void confirmQuitWithDrafts().then((ok) => {
			confirmingQuit = false;
			if (!ok) return;
			unloadConfirmed = true;
			app.quit();
		});
		return;
	}
	quitRequested = true;
	overlays?.quit();
	stopUpdateChecks?.();
	stopUpdateChecks = undefined;
	const needsGatewayClose = Boolean(gateway && !gatewayClosed);
	const needsChildStop = Boolean(child && !stopped);
	const needsSshCleanup = Boolean((sshAskpass || catalog) && !sshCleanupDone);
	if (!needsGatewayClose && !needsChildStop && !needsSshCleanup) return;
	event.preventDefault();
	void prepareForQuit().then(() => {
		if (!installingUpdate) app.quit();
	});
});
app.on("quit", () => child?.kill());
app.on("window-all-closed", () => {
	if (!integratedChrome && !recreatingWindow) app.quit();
});
app.on("activate", () => focusWindow());

void app
	.whenReady()
	.then(async () => {
		if (!primary) return;
		overlays = registerOverlays({ app, ipcMain, screen }, checkSender, focusWindow, log, updateTrayMenu);
		if (process.platform === "linux") {
			linuxPreferences = await readWindowPreferences(join(app.getPath("userData"), "window-preferences.json"));
			trayAvailable = await detectTrayHost();
		}
		// Packaged builds get the icon from the bundle; in dev the Dock would show Electron's.
		if (!app.isPackaged) app.dock?.setIcon(resolve(directory, "../../build/icon.png"));
		if (integratedChrome || trayAvailable) {
			const resources = resolve(app.isPackaged ? app.getAppPath() : resolve(directory, "../.."), "resources");
			const icon = nativeImage.createFromPath(
				resolve(resources, process.platform === "darwin" ? "trayTemplate.png" : "tray.png"),
			);
			if (process.platform === "darwin") icon.setTemplateImage(true);
			tray = new Tray(icon);
			tray.setToolTip("Argon");
			updateTrayMenu();
			if (process.platform === "win32" || process.platform === "linux") {
				tray.on("click", () => {
					if (window && !window.isDestroyed() && window.isVisible() && window.isFocused()) window.hide();
					else focusWindow();
				});
			}
		}
		// The renderer itself (main frame, local origin) may write the clipboard (Chromium's write-only permission)
		// and record audio for dictation (decisions D38). Never clipboard reads, video, screen capture or subframes.
		const isRenderer = (
			contents: Electron.WebContents | null,
			isMainFrame: boolean,
			requestingUrl: string | undefined,
		): boolean => {
			if (!window || window.isDestroyed() || contents !== window.webContents) return false;
			if (!isMainFrame || !requestingUrl) return false;
			try {
				const target = new URL(requestingUrl);
				const local = new URL(rendererUrl ?? origin);
				return target.protocol === local.protocol && target.host === local.host;
			} catch {
				return false;
			}
		};
		const allowed = (permission: string, mediaTypes: readonly string[] | undefined): boolean =>
			permission === "clipboard-sanitized-write" ||
			(permission === "media" &&
				mediaTypes !== undefined &&
				mediaTypes.length > 0 &&
				mediaTypes.every((t) => t === "audio"));
		session.defaultSession.setPermissionCheckHandler(
			(contents, permission, _origin, details) =>
				allowed(permission, details.mediaType ? [details.mediaType] : undefined) &&
				isRenderer(contents, details.isMainFrame, details.requestingUrl),
		);
		session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
			const mediaTypes = "mediaTypes" in details ? details.mediaTypes : undefined;
			callback(allowed(permission, mediaTypes) && isRenderer(contents, details.isMainFrame, details.requestingUrl));
		});
		const rendererRoot = resolve(directory, "../renderer");
		protocol.handle("argon", (request) => {
			const url = new URL(request.url);
			const path = resolve(rendererRoot, `.${decodeURIComponent(url.pathname)}`);
			if (url.hostname !== "app" || !path.startsWith(`${rendererRoot}${sep}`))
				return new Response(null, { status: 403 });
			return net.fetch(pathToFileURL(path).toString());
		});
		backendEnvironment = await desktopShellEnvironment();
		const home = resolve(backendEnvironment.ARGON_HOME ?? join(homedir(), ".argon"));
		// Pin the same absolute home for the worker, whose cwd differs from main's.
		if (process.platform !== "win32") backendEnvironment.ARGON_HOME = home;
		const baseEnvironment = { ...backendEnvironment };
		refreshHostProxy = (setting?: unknown) =>
			syncDesktopProxy({
				home,
				baseEnv: baseEnvironment,
				targetEnv: backendEnvironment,
				session: session.defaultSession,
				setting,
			});
		await refreshHostProxy();
		const sshClientOptions =
			process.platform !== "win32"
				? await (async () => {
						sshSecrets = await createSshSecretStore(join(app.getPath("userData"), "ssh-secrets.json"), {
							isAvailable: () =>
								safeStorage.isEncryptionAvailable() &&
								(process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text"),
							encrypt: (plainText) => safeStorage.encryptString(plainText),
							decrypt: (encrypted) => safeStorage.decryptString(encrypted),
						});
						sshAskpass = await createSshAskpassServer({
							askpassEntry: workerPath("askpass"),
							env: backendEnvironment,
							secrets: sshSecrets,
							emit: emitSshPrompt,
						});
						return {
							askpass: sshAskpass,
							secrets: sshSecrets,
							async onKeyInstallFallback(alias: string, canSave: boolean) {
								if (quitRequested || !window || window.isDestroyed()) return false;
								const labels = (app.getLocale().startsWith("zh") ? zhCN : en).environments.ssh.auth;
								const result = await dialog.showMessageBox(window, {
									type: "warning",
									message: labels.keyInstallFailed,
									detail: alias,
									buttons: canSave
										? [labels.keyInstallKeepSession, labels.persistSavePassword]
										: [labels.keyInstallKeepSession],
									defaultId: 0,
									cancelId: 0,
								});
								return result.response === 1;
							},
						};
					})()
				: undefined;
		const sshClient = createSsh(app.isPackaged, backendEnvironment, sshClientOptions);
		catalog = await createConnections(
			join(app.getPath("userData"), "connections.json"),
			app.isPackaged,
			workerPath("bridge"),
			backendEnvironment,
			emitLink,
			process.platform,
			{
				sshOptions: sshClientOptions,
				sshClient,
				maintenancePhase: (id) => runtime?.info(id).install?.phase,
				onRemoteVersion: (id, runningVersion, installedVersion) => {
					runtime?.remoteVersion(id, runningVersion, installedVersion);
				},
			},
		);
		const readOnlyLocation = isMacReadOnlyLocation();
		const nativeUpdater = readOnlyLocation ? undefined : await createNativeAutoUpdater();
		updater = await createUpdateManager({
			currentVersion: app.getVersion(),
			linuxPackage,
			preferencesPath: join(app.getPath("userData"), "updates.json"),
			downloadsDir: () => app.getPath("downloads"),
			locale: app.getLocale(),
			readOnlyLocation,
			nativeUpdater,
			fetch: async (url, init) => {
				await refreshHostProxy();
				return net.fetch(url, init);
			},
			openPath: (path) => shell.openPath(path),
			showItemInFolder: (path) => shell.showItemInFolder(path),
			emit: (state) => {
				if (window && !window.isDestroyed()) window.webContents.send("argon:updates:state", state);
			},
		});
		const dist = !app.isPackaged ? backendEnvironment.ARGON_RUNTIME_DIST : undefined;
		runtime = createRuntimeManager({
			source:
				app.isPackaged || dist
					? createPackageSource({
							version: app.getVersion(),
							cache: join(app.getPath("userData"), "runtime-cache"),
							dist,
							keys: [
								...RUNTIME_PUBLIC_KEYS,
								...(!app.isPackaged && backendEnvironment.ARGON_RUNTIME_PUBKEY
									? [backendEnvironment.ARGON_RUNTIME_PUBKEY]
									: []),
							],
							source: () => updater.source(),
							fetch: async (url) => {
								await refreshHostProxy();
								return net.fetch(url);
							},
						})
					: undefined,
			transport: createRuntimeTransport(app.isPackaged, backendEnvironment, undefined, sshClientOptions, sshClient),
			authorize: catalog.runtimeTarget,
			stopped: async (id) => {
				if (id !== activeId) return;
				await catalog.switchTo("local");
				activeId = "local";
				link = undefined;
				void loadWindow().catch(() => console.error("Could not load local environment"));
			},
			suspend: catalog.suspend,
			changed: () => {
				updateRemoteStatus();
				if (link) emitLink(link);
			},
			fixStatus: (id, state) => {
				if (state.progress?.step) {
					const now = Date.now();
					log.info("remote fix step", {
						connectionId: id,
						issue: remoteStatus?.issue,
						remedy: state.progress.remedy,
						step: state.progress.step,
						durationMs: now - (fixStepAt.get(id) ?? now),
					});
					fixStepAt.set(id, now);
				}
				fixState.set(id, { ...fixState.get(id), ...state });
				updateRemoteStatus();
			},
			emit: (state) => {
				if (state.connectionId === activeId && window && !window.isDestroyed())
					window.webContents.send("argon:connections:install-state", state);
			},
			reload: (id, restart) => {
				if (id === activeId && (restart || link?.state === "lost"))
					void loadWindow().catch(() => console.error("Could not load environment window"));
			},
		});
		void runtime.refresh().catch(() => console.error("Runtime manifest unavailable"));
		activeId = catalog.activeId;
		const local = createLocalService(home, workerPath("bridge"), backendEnvironment);
		function applyLocal(decision: LocalDecision) {
			localMode = decision.mode;
			catalog.connections.find((entry) => entry.id === "local")!.localMode = localMode;
			localFailure =
				"error" in decision
					? { connectionId: "local", state: "lost", failure: "unreachable", reason: decision.error.message }
					: undefined;
			if (localFailure) emitLink(localFailure);
		}
		applyLocal(await local.resolve());
		gateway = await startGateway({
			allowedOrigins: [rendererUrl ? new URL(rendererUrl).origin : origin],
			resolveTarget: async (id) => {
				if (id !== "local") {
					if (userIntent.delete(id)) attemptedIntent.add(id);
					return catalog.resolveTarget(id);
				}
				if (quitRequested) throw new TargetError("Application is quitting", "other", false);
				const previous = localMode;
				const decision = await local.resolve();
				applyLocal(decision);
				if (quitRequested) throw new TargetError("Application is quitting", "other", false);
				if (decision.mode === "embedded") {
					if (previous !== "embedded") {
						reloadLocal = true;
						emitLink({ connectionId: "local", state: "connecting" });
						startBackend();
					}
					throw new TargetError("Starting embedded backend", "other", false);
				}
				if ("error" in decision) throw decision.error;
				return decision.target;
			},
			inspectWelcome: async (id, welcome) => {
				const error = await catalog.inspectWelcome(id, welcome);
				const version = catalog.remoteVersion(id);
				const installedVersion = catalog.installedVersion(id);
				if (!error && version) runtime?.remoteVersion(id, version, installedVersion);
				return error;
			},
		});
		gateway.onLinkState((state) => {
			if (state.connectionId === "local") {
				// Ignore teardown of the old gateway link after switching to the embedded URL.
				if (localMode === "embedded") return;
				emitLink(state.state === "lost" && localFailure ? localFailure : catalog.mergeLink(state));
			} else {
				const merged = catalog.mergeLink(state);
				emitLink(merged);
				if (
					merged.state === "lost" &&
					merged.failure === "runtime_missing" &&
					attemptedIntent.delete(merged.connectionId) &&
					runtime?.cached(merged.connectionId)
				) {
					void runtime
						.fix(merged.connectionId, "install", { download: true })
						.catch((error) => log.warn("Automatic runtime install failed", error));
				}
			}
		});
		if (!quitRequested) {
			if (localMode === "embedded") startBackend();
			else await loadWindow();
			if (!process.env.ARGON_DESKTOP_SMOKE) {
				stopUpdateChecks = updater.startPeriodicChecks();
				if (updater.autoCheck()) void updater.check().catch(() => {});
			}
		}
	})
	.catch((error) => {
		log.error("desktop main failed", error);
		app.exit(1);
	});
