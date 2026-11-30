/**
 * The desktop shell's preload bridge (`window.argonDesktop`), shared by packages/desktop (implements
 * it) and packages/web (uses it when present). Not part of the Argon protocol: it never carries
 * session data, only which environment the window shows (docs/remote.md "main 本地入口"). Plain
 * JSON values and callbacks only; no shell commands or tokens cross it. The optional local
 * folder picker returns a path for backend validation, never for renderer IO.
 */

/** "dev-socket" exists only when main was started with ARGON_DEV_REMOTE_SOCKET. */
export type DesktopConnectionKind = "local" | "dev-socket" | "ssh" | "wsl";

/** Where an SSH alias actually points, as `ssh -G <alias>` resolved it when the connection was added or last confirmed. */
export interface WslTarget {
	distro: string;
	user: string;
}
export interface DesktopWslDistribution {
	name: string;
	version: number;
}

export interface SshTarget {
	hostname: string;
	user: string;
	port: number;
}

export interface DesktopConnection {
	/** "local" for this machine's built-in backend. */
	id: string;
	kind: DesktopConnectionKind;
	label: string;
	/** Secondary line, e.g. `user@host:port` or a socket path; display only. */
	detail?: string;
	/**
	 * Local only. "embedded": the desktop started its own backend (it holds the ARGON_HOME owner lock).
	 * "service": a resident service already owned this machine's ARGON_HOME, so the desktop attached to
	 * it over its socket instead (docs/remote.md 已定方案 9). Absent from older desktops: embedded.
	 */
	localMode?: "embedded" | "service";
	/** SSH only. */
	wsl?: WslTarget;
	alias?: string;
	target?: SshTarget;
}

/** A Host entry from the user's SSH config (literal names only; patterns and Match blocks are skipped). */
export interface DesktopSshHost {
	alias: string;
	/** HostName / User / Port as written in the config, when given; display only (no `ssh -G` is run to list). */
	hostname?: string;
	user?: string;
	port?: number;
	/** An existing connection already uses this alias. */
	added: boolean;
}

/**
 * Why main could not (re)establish the remote link. `code` is stable for the UI; `message` is a short
 * human-readable detail (never raw ssh output beyond the one relevant line).
 * - auth: key rejected / no usable credentials (the user must fix ssh, e.g. `ssh <alias>` in a terminal)
 * - host_key: unknown or changed host key (confirm it in a terminal first; Argon never accepts keys)
 * - network: DNS, refused, timeout
 * - runtime_missing: no Argon runtime on the remote (`.argon/current/bin/argon` not found)
 * - unsupported: remote platform or protocol out of range
 * - unreachable: the remote service holds its lock but does not answer (docs/remote.md 3.2 exit code 3)
 * - identity_changed: the alias now resolves to another target, or the backend reports another environment id
 * - remote_ended / link_timeout / other
 */
export type DesktopLinkFailure =
	| "wsl_missing"
	| "wsl_keepalive"
	| "auth"
	| "host_key"
	| "network"
	| "runtime_missing"
	| "unsupported"
	| "unreachable"
	| "identity_changed"
	| "remote_ended"
	| "link_timeout"
	| "other";

/** State of main's link to a remote backend (ssh start, the bridge process and the WebSocket over it). */
export type DesktopLinkState =
	| {
			connectionId: string;
			state: "connecting";
			/** SSH: "starting" while `argon start` runs on the remote, "bridging" while the bridge connects. */
			step?: "starting" | "bridging";
	  }
	| { connectionId: string; state: "connected"; persistent?: boolean; warning?: string }
	| { connectionId: string; state: "lost"; reason: string; failure?: DesktopLinkFailure };

/** Shown when a connection's target or environment changed since the user last confirmed it. */
export interface DesktopIdentityChange {
	connectionId: string;
	expected: { target?: SshTarget; environmentId?: string };
	actual: { target?: SshTarget; environmentId?: string };
}

/** Progress of installing or updating the Argon runtime on a remote (docs/remote.md 16). */
export interface DesktopInstallState {
	connectionId: string;
	phase: "probing" | "downloading" | "uploading" | "installing" | "restarting" | "stopping" | "done" | "failed";
	/** Bytes done / total, for downloading and uploading. */
	done?: number;
	total?: number;
	/** failed: a short reason; probing → unsupported: why the host cannot run Argon. */
	message?: string;
}

/** What is installed on the active remote and what this desktop could install there. */
export interface DesktopRuntimeInfo {
	/** The runtime this desktop ships (its own version); absent when no package is available (e.g. dev without ARGON_RUNTIME_DIST). */
	available?: { version: string; size: number };
	/** Version the running remote service reports ("dev" for source deployments); absent before the first connect. */
	remoteVersion?: string;
	/** True when `available` is newer than the running service and an update makes sense. */
	updateAvailable: boolean;
	install?: DesktopInstallState;
}

export interface DesktopConnections {
	activeId: string;
	connections: DesktopConnection[];
	/** Last link state of the active connection, when it is remote and has reported one. */
	link?: DesktopLinkState;
	/** Pending identity change of the active connection; the link stays down until confirmed. */
	identityChange?: DesktopIdentityChange;
	/** Remote runtime status of the active SSH or WSL connection. */
	runtime?: DesktopRuntimeInfo;
}

export interface DesktopConnectionsBridge {
	list(): Promise<DesktopConnections>;
	/**
	 * Remember `id` as the active environment and reload the window onto it (the page and all its
	 * state are discarded). Rejects for an unknown id; resolves without reloading when already active.
	 */
	switchTo(id: string): Promise<void>;
	/** Link changes of the active connection. Returns an unsubscribe function. */
	onLinkState(listener: (state: DesktopLinkState) => void): () => void;
	/** WSL discovery and connection management, available on Windows. */
	wslDistributions?(): Promise<DesktopWslDistribution[]>;
	wslUsers?(distro: string): Promise<{ users: string[]; defaultUser: string }>;
	addWsl?(target: WslTarget): Promise<DesktopConnection>;
	/** Stop the active service and return to local, without automatically starting it again. */
	stopRuntime?(id: string): Promise<void>;
	/** Host aliases from the user's SSH config. Absent on platforms without SSH support (Windows in 3.2). */
	sshHosts?(): Promise<DesktopSshHost[]>;
	/**
	 * Add an SSH connection for `alias`: main resolves it with `ssh -G` (no network) and stores the
	 * target. Does not connect or switch. Rejects for unknown aliases or an alias already added.
	 */
	addSsh?(alias: string): Promise<DesktopConnection>;
	/** Forget a non-local connection (never touches remote files or sessions). Rejects for the active one. */
	remove?(id: string): Promise<void>;
	/** Accept the new target / environment of the active connection and reconnect (window reloads). */
	confirmIdentity?(id: string): Promise<void>;
	/**
	 * Install (or update to) this desktop's runtime on the active remote connection: probe, download or reuse
	 * the verified package, upload (resumable), unpack. Progress arrives through onInstallState. Never
	 * stops a running service; resolves when installed (the new version is used from the next service start).
	 */
	installRuntime?(id: string): Promise<void>;
	/**
	 * Stop the remote service (interrupting running tasks — the UI confirms first), wait until it has
	 * really exited, then reload the window so `start` brings up the current version. Rejects when the
	 * stop is not confirmed in time; nothing is switched or retried then.
	 */
	restartRuntime?(id: string): Promise<void>;
	onInstallState?(listener: (state: DesktopInstallState) => void): () => void;
}

/** Release download source for desktop app updates and Linux remote runtimes. */
export type DesktopReleaseSource = "github" | "cnb";

export interface DesktopUpdateAsset {
	name: string;
	size: number;
}

export interface DesktopUpdateState {
	currentVersion: string;
	autoCheck: boolean;
	source: DesktopReleaseSource;
	status: "idle" | "checking" | "up-to-date" | "available" | "downloading" | "downloaded" | "failed";
	latestVersion?: string;
	releaseNotes?: string;
	releaseUrl?: string;
	asset?: DesktopUpdateAsset;
	done?: number;
	total?: number;
	downloadedPath?: string;
	checkedAt?: number;
	message?: string;
}

export interface DesktopUpdatesBridge {
	get(): Promise<DesktopUpdateState>;
	setPreferences(patch: { autoCheck?: boolean; source?: DesktopReleaseSource }): Promise<DesktopUpdateState>;
	check(): Promise<DesktopUpdateState>;
	download(): Promise<DesktopUpdateState>;
	openInstaller(): Promise<void>;
	revealInstaller(): Promise<void>;
	onState(listener: (state: DesktopUpdateState) => void): () => void;
}

export interface ArgonDesktopBridge {
	setTheme(theme: unknown): void;
	/** Opens the OS folder picker only for the active local desktop environment; cancellation returns undefined.
	 * The returned path is display/browse input, not a filesystem operation in the renderer.
	 */
	pickLocalDirectory?(): Promise<string | undefined>;
	/** Absent in builds without connection management. */
	connections?: DesktopConnectionsBridge;
	/** Absent in plain browser builds. */
	updates?: DesktopUpdatesBridge;
}
