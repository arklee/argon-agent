/**
 * WebSocket transport for the Argon protocol.
 *
 * Security: this server can run shell commands. It binds to loopback by default, rejects
 * upgrades whose Host or Origin is unexpected (DNS rebinding / cross-site pages), and requires
 * the token in the first frame before handling anything else.
 */

import { randomUUID, timingSafeEqual } from "node:crypto";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import {
	type ClientFrame,
	type MethodName,
	type MethodParams,
	type MethodResult,
	MIN_PROTOCOL_VERSION,
	normalizePermissionMode,
	PROTOCOL_VERSION,
	type ProtocolError,
	protocolMismatch,
	type ServerFrame,
} from "@argon/shared";
import { type WebSocket, WebSocketServer } from "ws";
import { legacyAskFrame } from "./ask-compat.ts";
import { ChunkedUploads } from "./chunked-upload.ts";
import { supportsCodexTools } from "./codex-support.ts";
import type { BackendConfig } from "./config.ts";
import { UnknownProcessError } from "./exec-session-manager.ts";
import { FileFinder } from "./find-files.ts";
import {
	copyEntry,
	createDir,
	createFile,
	deleteEntry,
	downloadFile,
	listDir,
	readFileForDisplay,
	renameEntry,
	saveUpload,
	writeTextFile,
} from "./fs-api.ts";
import { FsOperations } from "./fs-operations.ts";
import { searchFiles } from "./fs-search.ts";
import { gitCapabilities, gitCommitDiff, gitCommitFiles, gitDiff, gitLog, gitRepositories, gitStatus } from "./git.ts";
import { createLogger } from "./log.ts";
import type { ManagedSession } from "./managed-session.ts";

const log = createLogger("server");

import { browserStatus } from "./browser/provider.ts";
import { getPackageDetail, searchPackages } from "./package-gallery.ts";
import { canonicalProjectPath, projectTrustParent } from "./project-trust.ts";
import { NotFoundError, type SessionRegistry } from "./registry.ts";
import { listenUnix, removeSocket } from "./remote/socket.ts";
import { RequestError } from "./request-error.ts";
import { loadTerminalSpawn, TerminalManager } from "./terminals.ts";
import { TranscriptionStreams, transcriptionStatus } from "./transcription.ts";
import { findTranscriptionService, type TranscriptionKeyStore, transcriptionKeys } from "./transcription-services.ts";

import { webSearchKeys } from "./web-search/keys.ts";
import { findService } from "./web-search/services/index.ts";

// Keep every protocol method explicitly classified when Methods grows.
export const PACKAGE_LOCK: Record<MethodName, "exclusive" | "free"> = {
	"audio.transcriptionStatus": "free",
	"audio.services": "free",
	"audio.setKey": "exclusive",
	"audio.start": "free",
	"audio.append": "free",
	"audio.finish": "free",
	"audio.cancel": "free",
	"packages.list": "free",
	"packages.search": "free",
	"packages.detail": "free",
	"packages.change": "free",
	"extensions.list": "free",
	"extensions.setEnabled": "exclusive",
	"extensions.remove": "exclusive",
	"extensions.reload": "exclusive",
	"extensions.call": "exclusive",
	"extensions.clientModule": "free",
	"extensions.globalUi": "free",
	"environment.info": "free",
	"fs.listDir": "free",
	"fs.findFiles": "free",
	"fs.search": "free",
	"fs.writeFile": "free",
	"fs.createFile": "free",
	"fs.createDir": "free",
	"fs.rename": "free",
	"fs.delete": "free",
	"fs.copy": "free",
	"fs.downloadFile": "free",
	"models.list": "free",
	"sessions.list": "free",
	"subagents.list": "free",
	"subagents.setCustomize": "free",
	"subagents.mention": "free",
	"subagents.steer": "free",
	"subagents.stop": "free",
	"subagents.background": "free",
	"subagents.deliver": "free",
	"subagents.save": "free",
	"subagents.delete": "free",
	"sessions.create": "exclusive",
	"sessions.open": "exclusive",
	"sessions.attach": "free",
	"sessions.detach": "free",
	"sessions.reportEditorText": "free",
	"sessions.prompt": "exclusive",
	"sessions.getImages": "exclusive",
	"files.upload": "free",
	"files.uploadBegin": "free",
	"files.uploadChunk": "free",
	"files.uploadCommit": "free",
	"files.uploadAbort": "free",
	"presets.get": "free",
	"presets.save": "free",
	"presets.apply": "free",
	"onboarding.get": "free",
	"onboarding.update": "free",
	"tools.status": "free",
	"tools.install": "free",
	"tools.upload": "free",
	"git.repositories": "free",
	"git.status": "free",
	"git.diff": "free",
	"git.commitDiff": "free",
	"git.commitFiles": "free",
	"git.log": "free",
	"terminal.list": "free",
	"terminal.create": "free",
	"terminal.attach": "free",
	"terminal.detach": "free",
	"terminal.write": "free",
	"terminal.resize": "free",
	"terminal.close": "free",
	"terminal.rename": "free",
	"fs.readFile": "free",
	"sessions.editMessage": "exclusive",
	"sessions.continue": "exclusive",
	"sessions.clearQueue": "exclusive",
	"sessions.abort": "free",
	"sessions.stopProcess": "free",
	"sessions.setModel": "exclusive",
	"sessions.setThinkingLevel": "exclusive",
	"sessions.setPermissionMode": "exclusive",
	"sessions.setPlanMode": "exclusive",
	"sessions.rename": "exclusive",
	"sessions.mcpAction": "exclusive",
	"sessions.setSkillEnabled": "exclusive",
	"sessions.reloadResources": "exclusive",
	"sessions.compact": "exclusive",
	"sessions.commands": "exclusive",
	"sessions.completeCommand": "exclusive",
	"sessions.completeFile": "exclusive",
	"sessions.setArchived": "exclusive",
	"sessions.setPinned": "exclusive",
	"sessions.clearDiagnostics": "exclusive",
	"sessions.delete": "exclusive",
	"sessions.folderlessInfo": "exclusive",
	"sessions.switchBranch": "exclusive",
	"sessions.fork": "exclusive",
	"sessions.clone": "exclusive",
	"sessions.getTree": "exclusive",
	"sessions.getTreeSummary": "exclusive",
	"sessions.getTreeNodeDetail": "exclusive",
	"sessions.getContextBreakdown": "exclusive",
	"sessions.getLiveHttpExchange": "exclusive",
	"sessions.navigateTree": "exclusive",
	"sessions.setEntryLabel": "exclusive",
	"providers.list": "free",
	"providers.accountUsage": "free",
	"providers.checkin": "free",
	"auth.login": "free",
	"auth.flows": "free",
	"auth.respond": "free",
	"auth.cancel": "free",
	"auth.logout": "free",
	"accounts.add": "free",
	"accounts.rename": "free",
	"accounts.remove": "free",
	"accounts.setPool": "free",
	"auth.config.get": "free",
	"auth.config.set": "free",
	"models.config.get": "free",
	"models.config.set": "free",
	"models.refreshCatalog": "free",
	"providers.save": "free",
	"providers.remove": "free",
	"providers.discoverModels": "free",
	"plugins.list": "free",
	"plugins.enable": "free",
	"plugins.disable": "free",
	"plugins.search": "free",
	"plugins.detail": "free",
	"plugins.checkUpdates": "free",
	"plugins.change": "free",
	"browser.status": "free",
	"browser.launch": "free",
	"settings.get": "free",
	"webSearch.services": "free",
	"webSearch.setKey": "exclusive",
	"settings.update": "exclusive",
	"settings.updateProject": "exclusive",
	"settings.config.getText": "exclusive",
	"settings.config.setText": "exclusive",
	"settings.updateArgonProject": "exclusive",
	"mcp.config.get": "exclusive",
	"mcp.config.saveServer": "exclusive",
	"mcp.config.removeServer": "exclusive",
	"mcp.config.importServers": "exclusive",
	"mcp.config.setEnabled": "exclusive",
	"mcp.config.getText": "exclusive",
	"mcp.config.setText": "exclusive",
	"projects.list": "free",
	"projects.update": "exclusive",
	"projects.setTrust": "exclusive",
	"resources.list": "free",
	"resources.readText": "free",
	"resources.writeText": "exclusive",
	"resources.createSkill": "exclusive",
	"resources.createPrompt": "exclusive",
	"resources.delete": "exclusive",
	"resources.setEnabled": "exclusive",
	"sessions.unload": "exclusive",
	"interactions.respond": "free",
	"interactions.tuiAction": "free",
};

const AUTH_TIMEOUT_MS = 5000;
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024;

type Handler<M extends MethodName> = (params: MethodParams<M>, conn: Connection) => Promise<MethodResult<M>>;
type HandlerTable = { [M in MethodName]: Handler<M> };

function tokensMatch(a: string, b: string): boolean {
	const ab = Buffer.from(a);
	const bb = Buffer.from(b);
	return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function isLoopbackHost(host: string): boolean {
	return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

export function isUpgradeAllowed(
	req: IncomingMessage,
	config: BackendConfig,
): { ok: true } | { ok: false; reason: string } {
	const origin = req.headers.origin;
	if (origin && !config.allowedOrigins.includes(origin)) return { ok: false, reason: `origin not allowed: ${origin}` };
	if (isLoopbackHost(config.host)) {
		const hostHeader = req.headers.host ?? "";
		const allowedHosts = [`127.0.0.1:${config.port}`, `localhost:${config.port}`, `[::1]:${config.port}`];
		if (!allowedHosts.includes(hostHeader)) return { ok: false, reason: `host not allowed: ${hostHeader}` };
	}
	return { ok: true };
}

export class Connection {
	authenticated = false;
	supportsAsk = false;
	alive = true;
	readonly transcription: TranscriptionStreams;
	readonly attached = new Map<string, () => void>();
	readonly attachedTerminals = new Map<string, () => void>();
	private unsubscribeTerminals: (() => void) | undefined;
	private unsubscribeGlobal: (() => void) | undefined;

	constructor(
		readonly socket: WebSocket,
		readonly id: number,
		private readonly registry: SessionRegistry,
		private readonly terminals: TerminalManager,
		transcriptionKeyStore?: TranscriptionKeyStore,
	) {
		this.transcription = new TranscriptionStreams(
			registry.modelRuntime,
			undefined,
			() => registry.readSettings(undefined).argon.transcriptionSource ?? "auto",
			transcriptionKeyStore,
			() => registry.readSettings(undefined).argon.transcriptionCustom,
		);
	}

	send(frame: ServerFrame): void {
		if (this.socket.readyState !== this.socket.OPEN) return;
		if (this.socket.bufferedAmount > MAX_BUFFERED_BYTES) {
			// The client cannot keep up; drop it. It will reconnect and resync from a snapshot.
			log.warn(`connection ${this.id} too slow, closing`);
			this.socket.close(1013, "client too slow");
			return;
		}
		this.socket.send(JSON.stringify(this.supportsAsk ? frame : legacyAskFrame(frame)));
	}

	onAuthenticated(): void {
		this.authenticated = true;
		this.unsubscribeTerminals = this.terminals.onGlobalEvent((event) => this.send({ kind: "global_event", event }));
		this.unsubscribeGlobal = this.registry.onGlobalEvent((event) => {
			if (event.type === "session_unloaded") this.detach(event.sessionId);
			this.send({ kind: "global_event", event });
		});
	}

	/** Subscribe this connection to a session's events. Must be called synchronously after taking a snapshot. */
	attach(sessionId: string): void {
		if (this.attached.has(sessionId)) return;
		const session = this.registry.require(sessionId);
		const unsubscribe = session.subscribeClient((envelope) => this.send({ kind: "session_event", envelope }));
		this.attached.set(sessionId, unsubscribe);
	}

	detach(sessionId: string): void {
		this.attached.get(sessionId)?.();
		this.attached.delete(sessionId);
	}

	attachTerminal(id: string): void {
		if (!this.attachedTerminals.has(id))
			this.attachedTerminals.set(
				id,
				this.terminals.subscribe(id, (event) => this.send({ kind: "terminal_event", event })),
			);
	}
	detachTerminal(id: string): void {
		this.attachedTerminals.get(id)?.();
		this.attachedTerminals.delete(id);
	}
	dispose(): void {
		this.transcription.dispose();
		for (const unsubscribe of this.attachedTerminals.values()) unsubscribe();
		this.attachedTerminals.clear();
		this.unsubscribeTerminals?.();
		for (const unsubscribe of this.attached.values()) unsubscribe();
		this.attached.clear();
		this.unsubscribeGlobal?.();
	}
}

export function createHandlers(
	registry: SessionRegistry,
	config: BackendConfig,
	uploads: ChunkedUploads,
	terminals?: TerminalManager,
): HandlerTable {
	const empty = {} as Record<string, never>;
	const fsOperations = new FsOperations();
	const fileFinder = new FileFinder(config.agentDir);
	const parent = (path: string) => dirname(resolve(path.replace(/^~(?=$|[/\\])/, homedir())));
	const changed = (paths: string[]) => {
		const directories = [...new Set(paths.map(parent))];
		fileFinder.invalidate(directories);
		registry.broadcast({ type: "fs_changed", directories });
	};
	const searchKeys = () => webSearchKeys(config.argonHome);
	const terminal = () => {
		if (!terminals) throw new RequestError("internal", "Terminal support unavailable");
		terminals.requireAvailable();
		return terminals;
	};
	const requireWritable = (sessionId: string) => {
		const session = registry.require(sessionId);
		if (session.isReadOnly) throw new RequestError("bad_request", "Session is read-only (subagent transcript)");
		return session;
	};
	return {
		"webSearch.services": async () => ({ services: searchKeys().list() }),
		"webSearch.setKey": async (params) => {
			if (!findService(params.service)) throw new RequestError("bad_request", "Unknown web search service.");
			if (params.key !== null && (typeof params.key !== "string" || !params.key.trim()))
				throw new RequestError("bad_request", "Web search API key must not be empty.");
			await searchKeys().set(params.service, params.key);
			registry.refreshProviderFeatures();
			return empty;
		},
		"audio.transcriptionStatus": async () =>
			transcriptionStatus(
				registry.modelRuntime,
				registry.readSettings(undefined).argon.transcriptionSource,
				transcriptionKeys(config.argonHome),
				registry.readSettings(undefined).argon.transcriptionCustom,
			),
		"audio.services": async () => ({
			services: transcriptionKeys(config.argonHome).list(registry.readSettings(undefined).argon.transcriptionCustom),
		}),
		"audio.setKey": async (params) => {
			if (!findTranscriptionService(params.service))
				throw new RequestError("bad_request", "Unknown transcription service.");
			if (params.key !== null && (typeof params.key !== "string" || !params.key.trim()))
				throw new RequestError("bad_request", "Transcription API key must not be empty.");
			await transcriptionKeys(config.argonHome).set(params.service, params.key);
			registry.notifyProvidersChanged();
			return empty;
		},
		"audio.start": async (p, conn) => conn.transcription.start(p.language),
		"audio.append": async (p, conn) => {
			conn.transcription.append(p.streamId, p.data);
			return empty;
		},
		"audio.finish": async (p, conn) => conn.transcription.finish(p.streamId),
		"audio.cancel": async (p, conn) => {
			conn.transcription.cancel(p.streamId);
			return empty;
		},
		"terminal.list": async (p) => ({ terminals: terminal().list(p.cwd) }),
		"terminal.create": async (p) => terminal().create(p.cwd, p.cols, p.rows, p.startDir),
		"terminal.attach": async (p, conn) => {
			conn.detachTerminal(p.terminalId);
			const result = terminal().attach(p.terminalId, p.sinceSeq);
			conn.attachTerminal(p.terminalId);
			return result;
		},
		"terminal.detach": async (p, conn) => {
			terminal();
			conn.detachTerminal(p.terminalId);
			return empty;
		},
		"terminal.write": async (p) => {
			terminal().write(p.terminalId, p.data);
			return empty;
		},
		"terminal.resize": async (p) => {
			terminal().resize(p.terminalId, p.cols, p.rows);
			return empty;
		},
		"terminal.close": async (p) => {
			terminal().close(p.terminalId);
			return empty;
		},
		"terminal.rename": async (p) => terminal().rename(p.terminalId, p.title),
		"environment.info": async () => config.environment,
		"tools.status": async () => ({ status: await registry.searchTools.status() }),
		"tools.install": async (params) => ({ status: await registry.searchTools.install(params) }),
		"tools.upload": async (params) => ({
			status: await registry.searchTools.upload(params.tool, params.name, params.data),
		}),
		"fs.findFiles": async (params) => fileFinder.find(params.root, params.query, params.limit),
		"fs.search": async (params) => searchFiles(config.agentDir, params),
		"fs.listDir": async (params) =>
			listDir(
				params.path,
				params.dirsOnly ?? true,
				params.tree,
				undefined,
				params.includeHidden,
				params.includeIgnored,
			),
		"git.repositories": async (params) => gitRepositories(params),
		"git.status": async (params) => gitStatus(params, registry.gitWatcher),
		"git.diff": async (params) => gitDiff(params),
		"git.log": async (params) => gitLog(params),
		"git.commitDiff": async (params) => gitCommitDiff(params),
		"git.commitFiles": async (params) => gitCommitFiles(params),
		"fs.readFile": async (params) => readFileForDisplay(params.target, params.cwd, params.ifChanged, params.literal),
		"fs.writeFile": async (params) => writeTextFile(params.path, params.text, params.expected, params.force),
		"fs.createFile": (params) =>
			fsOperations.run(params.operationId, "fs.createFile", params, async () => {
				const result = await createFile(params.path);
				changed([result.path]);
				return result;
			}),
		"fs.createDir": (params) =>
			fsOperations.run(params.operationId, "fs.createDir", params, async () => {
				const result = await createDir(params.path);
				changed([result.path]);
				return result;
			}),
		"fs.rename": (params) =>
			fsOperations.run(params.operationId, "fs.rename", params, async () => {
				const result = await renameEntry(params.from, params.to, params.uniqueSuffix);
				changed([params.from, result.path]);
				return result;
			}),
		"fs.delete": (params) =>
			fsOperations.run(params.operationId, "fs.delete", params, async () => {
				const result = await deleteEntry(params.path);
				changed([params.path]);
				return result;
			}),
		"fs.copy": (params) =>
			fsOperations.run(params.operationId, "fs.copy", params, async () => {
				const result = await copyEntry(params.from, params.to, params.uniqueSuffix);
				changed([params.from, result.path]);
				return result;
			}),
		"fs.downloadFile": async (params) => downloadFile(params.path),
		"files.upload": async (params) => saveUpload(config.argonHome, params.name, params.data),
		"files.uploadBegin": async (p) => uploads.begin(p.name, p.size),
		"files.uploadChunk": async (p) => uploads.chunk(p.uploadId, p.offset, p.data),
		"files.uploadCommit": async (p) => uploads.commit(p.uploadId, p.sha256),
		"files.uploadAbort": async (p) => uploads.abort(p.uploadId),
		"sessions.getImages": async (params) => ({
			images: registry.require(params.sessionId).getImages({ toolCallId: params.toolCallId, itemId: params.itemId }),
		}),
		"models.list": async (params) => registry.listModels(typeof params?.cwd === "string" ? params.cwd : undefined),
		"sessions.list": async (params) => ({ sessions: await registry.list(params.cwd, params.includeEmptyId) }),
		"subagents.list": async (params) =>
			registry.subagentListing(typeof params?.cwd === "string" ? params.cwd : undefined),
		"subagents.steer": async (p) => ({
			disposition: await requireWritable(p.sessionId).steerManagedSubagent(p.target, p.text, p.clientMessageId),
		}),
		"subagents.stop": async (p) => ({ stopped: requireWritable(p.sessionId).requireSubagentManager().stop(p.target) }),
		"subagents.background": async (p) => ({
			moved: requireWritable(p.sessionId).requireSubagentManager().background(p.target),
		}),
		"subagents.deliver": async (p) => {
			const session = requireWritable(p.sessionId);
			if (session.isRunning) throw new RequestError("conflict", "Parent session is running");
			return { delivered: session.requireSubagentManager().outbox.deliverHeld() };
		},
		"subagents.setCustomize": async (params) => registry.setSubagentCustomize(params.enabled, params.cwd),
		"subagents.mention": async (params) => {
			return requireWritable(params.sessionId).mentionSubagent(params);
		},
		"subagents.save": async (params) =>
			registry.saveSubagent(params.preset, typeof params?.cwd === "string" ? params.cwd : undefined),
		"subagents.delete": async (params) =>
			registry.deleteSubagent(params.name, typeof params?.cwd === "string" ? params.cwd : undefined),
		"sessions.create": async (params, conn) => {
			let session: ManagedSession;
			if ("folderless" in params && params.folderless === true) session = await registry.createFolderless();
			else if ("cwd" in params && typeof params.cwd === "string" && params.cwd)
				session = await registry.create(params.cwd);
			else throw new RequestError("bad_request", "cwd or folderless is required");
			const snapshot = session.clientSnapshot();
			conn.attach(session.sessionId);
			return snapshot;
		},
		"sessions.open": async (params, conn) => {
			const session = await registry.open(params.sessionPath);
			const snapshot = session.clientSnapshot();
			conn.attach(session.sessionId);
			return snapshot;
		},
		"sessions.attach": async (params, conn) => {
			const session = registry.require(params.sessionId);
			const events = params.sinceSeq !== undefined ? session.eventsSince(params.sinceSeq) : undefined;
			const snapshot = events ? undefined : session.clientSnapshot();
			if (events) session.markDelivered(events.at(-1)?.seq ?? session.snapshot().seq);
			conn.attach(params.sessionId);
			return snapshot ? { snapshot } : { events: events ?? [] };
		},
		"sessions.detach": async (params, conn) => {
			conn.detach(params.sessionId);
			return empty;
		},
		"sessions.reportEditorText": async (params) => {
			registry.require(params.sessionId).setReportedEditorText(params.text);
			return empty;
		},
		"sessions.prompt": async (params) => {
			if (!params.clientMessageId) throw new RequestError("bad_request", "clientMessageId is required");
			const session = registry.require(params.sessionId);
			if (session.isReadOnly) throw new RequestError("bad_request", "Session is read-only (subagent transcript)");
			return { disposition: await session.prompt(params) };
		},
		"sessions.stopProcess": async ({ sessionId, processId }) => {
			try {
				requireWritable(sessionId).stopProcess(processId);
			} catch (error) {
				if (error instanceof UnknownProcessError) throw new RequestError("not_found", error.message);
				throw error;
			}
			return empty;
		},
		"sessions.abort": async (params) => {
			await registry.require(params.sessionId).abort();
			return empty;
		},
		"sessions.setModel": async (params) => {
			requireWritable(params.sessionId);
			await registry.setModel(params.sessionId, params.model);
			return empty;
		},
		"sessions.setThinkingLevel": async (params) => {
			requireWritable(params.sessionId);
			await registry.setThinkingLevel(params.sessionId, params.level);
			return empty;
		},
		"presets.get": async (params) => registry.getPresets(params.sessionId),
		"presets.save": async (params) => registry.saveAgentConfig(params.config),
		"presets.apply": async (params) => registry.applyPreset(params),
		"onboarding.get": async () => registry.onboarding.get(),
		"onboarding.update": async (params) => registry.onboarding.update(params),
		"sessions.setPlanMode": async (params) => {
			if (typeof params.active !== "boolean") throw new RequestError("bad_request", "Invalid Plan Mode state");
			requireWritable(params.sessionId).setPlanMode(params.active);
			return empty;
		},
		"sessions.setPermissionMode": async (params) => {
			const mode = normalizePermissionMode(params.mode);
			if (!mode) throw new RequestError("bad_request", `Invalid permissionMode: "${String(params.mode)}"`);
			requireWritable(params.sessionId).setPermissionMode(mode);
			return empty;
		},
		"sessions.rename": async (params) => {
			requireWritable(params.sessionId).rename(params.name);
			return empty;
		},
		"sessions.setSkillEnabled": async (params) => {
			requireWritable(params.sessionId).setSkillEnabled(params.path, params.enabled);
			return empty;
		},
		"sessions.reloadResources": async ({ sessionId }) => {
			const session = requireWritable(sessionId);
			await session.refreshProjectTrust(true);
			return { pending: session.configRefreshPending };
		},
		"sessions.mcpAction": async (params) => {
			const error = await requireWritable(params.sessionId).mcpAction({
				server: params.server,
				action: params.action,
				exposure: params.exposure,
			});
			return error ? { error } : {};
		},
		"sessions.editMessage": async (params) => ({
			disposition: await requireWritable(params.sessionId).editMessage(params),
		}),
		"sessions.continue": async (params) => ({
			disposition: await requireWritable(params.sessionId).continueTurn(params),
		}),
		"sessions.clearQueue": async (params) => requireWritable(params.sessionId).clearQueue(),
		"sessions.compact": async (params) => {
			requireWritable(params.sessionId).compact(params.customInstructions);
			return empty;
		},
		"sessions.commands": async (params) => ({ commands: registry.require(params.sessionId).listCommands() }),
		"sessions.completeCommand": async (params) => ({
			items: await registry.require(params.sessionId).completeCommand(params.name, params.argumentPrefix),
		}),
		"sessions.completeFile": async (params) =>
			(await registry.require(params.sessionId).completeFile(params.textBeforeCursor)) ?? null,
		"sessions.setPinned": async (params) => {
			if (typeof params.sessionPath !== "string" || typeof params.pinned !== "boolean")
				throw new RequestError("bad_request", "sessionPath and pinned are required");
			await registry.setPinned(params.sessionPath, params.pinned);
			return empty;
		},
		"sessions.setArchived": async (params) => {
			if (typeof params.sessionPath !== "string" || typeof params.archived !== "boolean") {
				throw new RequestError("bad_request", "sessionPath and archived are required");
			}
			await registry.setArchived(params.sessionPath, params.archived);
			return empty;
		},
		"sessions.clearDiagnostics": async (params) => {
			registry.require(params.sessionId).clearDiagnostics();
			return empty;
		},
		"sessions.delete": async (params) => {
			await registry.delete(params.sessionPath);
			return empty;
		},
		"sessions.folderlessInfo": async (params) => registry.folderlessInfo(params.sessionPath),
		"sessions.switchBranch": async (params) => {
			await requireWritable(params.sessionId).switchBranch(params.itemId, params.direction);
			return empty;
		},
		"sessions.fork": async (params) => {
			requireWritable(params.sessionId);
			return registry.fork(params.sessionId, params.itemId);
		},
		"sessions.clone": async (params) => {
			requireWritable(params.sessionId);
			return registry.clone(params.sessionId, params.leafId);
		},
		"sessions.getTree": async (params) => registry.require(params.sessionId).getTree(),
		"sessions.getTreeSummary": async (params) => registry.require(params.sessionId).getTree("summary"),
		"sessions.getTreeNodeDetail": async (params) => registry.require(params.sessionId).getTree(params).nodes[0] ?? null,
		"sessions.getContextBreakdown": async (params) => registry.require(params.sessionId).getContextBreakdown(),
		"sessions.getLiveHttpExchange": async (params) => ({
			exchange: registry.require(params.sessionId).getLiveHttpExchange(params.entryId),
		}),
		"sessions.navigateTree": async (params) => requireWritable(params.sessionId).navigateToEntry(params),
		"sessions.setEntryLabel": async (params) => {
			requireWritable(params.sessionId).setEntryLabel(params.entryId, params.label);
			return empty;
		},
		"auth.config.get": async () => registry.readAuthText(),
		"auth.config.set": ({ text, version }) => registry.writeAuthText(text, version),
		"models.config.get": () => registry.modelsConfig.get(),
		"models.config.set": ({ text, version }) => registry.modelsConfig.set(text, version),
		"models.refreshCatalog": () => registry.refreshModelCatalog(),
		"providers.save": async ({ id, config, create }) => {
			await registry.modelsConfig.saveProvider(id, config, create);
			return {};
		},
		"providers.remove": async ({ id }) => {
			await registry.modelsConfig.removeProvider(id);
			return {};
		},
		"providers.discoverModels": async (params) => {
			try {
				return await registry.modelsConfig.discoverModels(params);
			} catch (error) {
				if (error instanceof RequestError) throw error;
				// Auth and HTTP errors may contain credentials. Keep them out of server logs.
				throw new RequestError("bad_request", "Could not discover models. Check the endpoint and credentials.");
			}
		},
		"providers.list": async () => ({ providers: await registry.auth.listProviders() }),
		"providers.accountUsage": async (params) => ({ usage: await registry.accountPool.usage(params.providerId) }),
		"providers.checkin": async (params) => ({
			result: await registry.autoCheckin.checkin(params.providerId, "manual"),
		}),
		"accounts.add": (params) => registry.accounts.add(params.baseProvider, params.type, params.label, registry.auth),
		"accounts.rename": async (params) => {
			registry.accounts.rename(params.providerId, params.label);
			return {};
		},
		"accounts.setPool": async (params) => {
			registry.accounts.setPool(params.baseProvider, params.pool);
			return {};
		},
		"accounts.remove": async (params) => {
			await registry.accounts.remove(params.providerId);
			return {};
		},
		"auth.login": async (params) => ({ flowId: registry.auth.start(params.providerId, params.type) }),
		"auth.flows": async () => ({ flows: registry.auth.list() }),
		"auth.respond": async (params) => ({
			accepted: registry.auth.respond(params.flowId, params.promptId, params.value),
		}),
		"auth.cancel": async (params) => {
			registry.auth.cancel(params.flowId);
			return empty;
		},
		"auth.logout": async (params) => {
			await registry.auth.logout(params.providerId);
			return empty;
		},
		"plugins.enable": async (params) => {
			if (params.confirmed !== true)
				throw new RequestError("bad_request", "Enabling plugins requires user confirmation");
			return { status: await registry.magpie.enable(params) };
		},
		"plugins.disable": async () => ({ status: await registry.magpie.disable() }),
		"plugins.list": async () => ({ ...(await registry.magpie.list()), available: true }),
		"plugins.search": async (params) => ({ results: await registry.magpie.search(params.query) }),
		"plugins.detail": async (params) => registry.magpie.detail(params.name),
		"plugins.checkUpdates": async () => registry.magpie.checkUpdates(),
		"plugins.change": async (params) => {
			if (params.confirmed !== true) {
				throw new RequestError("bad_request", "Plugin changes must be confirmed by the user (confirmed: true)");
			}
			return { message: await registry.changePlugin(params.action, params.spec) };
		},
		"mcp.config.get": async (p) => registry.mcpConfig.get(p.cwd),
		"mcp.config.getText": async (p) => registry.mcpConfig.getText(p),
		"mcp.config.setText": async (p) => registry.mcpConfig.setText(p),
		"mcp.config.saveServer": async (p) => {
			await registry.mcpConfig.saveServer(p);
			return empty;
		},
		"mcp.config.importServers": async (p) => registry.mcpConfig.importServers(p),
		"mcp.config.removeServer": async (p) => {
			await registry.mcpConfig.removeServer(p);
			return empty;
		},
		"mcp.config.setEnabled": async (p) => {
			await registry.mcpConfig.setEnabled(p);
			return empty;
		},
		"settings.updateArgonProject": async (p) => {
			try {
				await registry.updateArgonProject(p);
			} catch (error) {
				throw new RequestError("bad_request", String(error));
			}
			return empty;
		},
		"browser.status": async () => browserStatus(config.agentDir, registry.readSettings(undefined).argon.browser),
		"browser.launch": async () => browserStatus(config.agentDir, registry.readSettings(undefined).argon.browser, true),
		"settings.get": async (params) => registry.readSettings(params.cwd),
		"packages.list": async () => registry.packages.status(),
		"packages.search": async (params) => searchPackages(params),
		"packages.detail": async ({ name }) => getPackageDetail(name),
		"packages.change": async (params) => registry.packages.start(params),
		"extensions.list": async ({ includeHidden }) => registry.listExtensions(includeHidden === true),
		"extensions.setEnabled": async (params) => {
			await registry.changeExtension(params.id, { enabled: params.enabled });
			return empty;
		},
		"extensions.remove": async (params) => {
			await registry.changeExtension(params.id, { remove: true });
			return empty;
		},
		"extensions.call": async (params) => ({
			result: params.sessionId
				? await requireWritable(params.sessionId).callExtension(params.namespace, params.method, params.params)
				: await registry.globalExtensions.call(params.namespace, params.method, params.params),
		}),
		"extensions.clientModule": async (params) =>
			params.sessionId
				? registry.require(params.sessionId).getExtensionClientModule(params.namespace, params.kind)
				: registry.globalExtensions.clientModule(params.namespace, params.kind),
		"extensions.globalUi": async () => registry.globalExtensions.snapshot(),
		"extensions.reload": async () => {
			await registry.reloadExtensions();
			return empty;
		},
		"settings.update": async (params) => {
			if (
				params.argon?.permissions?.defaultMode !== undefined &&
				!normalizePermissionMode(params.argon.permissions.defaultMode)
			)
				throw new RequestError(
					"bad_request",
					`Invalid permissionMode: "${String(params.argon.permissions.defaultMode)}"`,
				);
			await registry.updateSettings(params);
			return empty;
		},
		"settings.updateProject": async (params) => {
			if (typeof params.cwd !== "string" || !params.cwd) throw new RequestError("bad_request", "cwd is required");
			const info = await stat(params.cwd).catch(() => undefined);
			if (!info?.isDirectory()) throw new RequestError("bad_request", `Not a directory: ${params.cwd}`);
			try {
				registry.updateProjectSettings(params.cwd, params.set, params.unset);
			} catch (error) {
				throw new RequestError("bad_request", error instanceof Error ? error.message : String(error));
			}
			return empty;
		},
		"settings.config.getText": async (params) => registry.readSettingsText(params),
		"settings.config.setText": async (params) => registry.writeSettingsText(params, params.text, params.version),
		"projects.list": async () => ({ projects: await registry.listProjects() }),
		"projects.update": async (params) => {
			if (!params.cwd) throw new RequestError("bad_request", "cwd is required");
			if (params.name !== undefined && typeof params.name !== "string")
				throw new RequestError("bad_request", "name must be a string");
			// Only adding needs the folder; removing must work after the folder is gone (addedAt 0).
			if (params.addedAt) {
				const info = await stat(params.cwd).catch(() => undefined);
				if (!info?.isDirectory()) throw new RequestError("bad_request", `Not a directory: ${params.cwd}`);
			}
			await registry.updateProject(params);
			return empty;
		},
		"projects.setTrust": async (params) => {
			if (typeof params.cwd !== "string" || !params.cwd.trim())
				throw new RequestError("bad_request", "cwd is required");
			if (!["trust", "trust_parent", "deny", "trust_session", "deny_session"].includes(params.decision)) {
				throw new RequestError("bad_request", "Invalid project trust decision");
			}
			if (params.decision === "trust_parent" && projectTrustParent(canonicalProjectPath(params.cwd)) === undefined) {
				throw new RequestError("bad_request", "The project folder has no parent");
			}
			await registry.setProjectTrust(params);
			return empty;
		},
		"resources.list": async (params) => registry.resources.list(params.cwd),
		"resources.readText": async (params) => registry.resources.readText(params),
		"resources.writeText": async (params) => registry.resources.writeText(params),
		"resources.createSkill": async (params) => registry.resources.createSkill(params),
		"resources.createPrompt": async (params) => registry.resources.createPrompt(params),
		"resources.delete": async (params) => {
			await registry.resources.delete(params);
			return empty;
		},
		"resources.setEnabled": async (params) => {
			await registry.resources.setEnabled(params);
			return empty;
		},
		"sessions.unload": async (params) => {
			await registry.unload(params.sessionId);
			return empty;
		},
		"interactions.tuiAction": async (params) =>
			registry.require(params.sessionId).tuiAction(params.interactionId, params.revision, params.action),
		"interactions.respond": async (params) => {
			const accepted = registry.require(params.sessionId).respond(params.interactionId, params.response);
			return { accepted };
		},
	};
}

export interface RunningServer {
	server: Server;
	url: string;
	close(): Promise<void>;
}

export async function startServer(registry: SessionRegistry, config: BackendConfig): Promise<RunningServer> {
	const optionalCapabilities = await gitCapabilities();
	const socketPath = config.socketPath;
	if (socketPath === "") throw new Error("ARGON_SOCKET must not be empty");
	const uploads = new ChunkedUploads(config.argonHome);
	await uploads.start();
	const instanceId = randomUUID();
	const terminals = new TerminalManager(config.argonHome, await loadTerminalSpawn());
	const handlers = createHandlers(registry, config, uploads, terminals);
	const connections = new Set<Connection>();
	let nextConnectionId = 1;

	const server = createServer((req, res) => {
		if (req.url === "/health") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true }));
			return;
		}
		res.writeHead(404);
		res.end();
	});

	const wss = new WebSocketServer({
		noServer: true,
		maxPayload: 64 * 1024 * 1024,
		perMessageDeflate: socketPath ? { threshold: 1024 } : false,
	});

	server.on("upgrade", (req, socket, head) => {
		const check = socketPath ? { ok: true as const } : isUpgradeAllowed(req, config);
		if (!check.ok) {
			log.warn(`rejected upgrade: ${check.reason}`);
			socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
			socket.destroy();
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
	});

	wss.on("connection", (socket: WebSocket) => {
		const conn = new Connection(socket, nextConnectionId++, registry, terminals, transcriptionKeys(config.argonHome));
		connections.add(conn);
		const authTimer = setTimeout(() => {
			if (!conn.authenticated) socket.close(4401, "authentication timeout");
		}, AUTH_TIMEOUT_MS);

		socket.on("pong", () => {
			conn.alive = true;
		});
		socket.on("message", (data) => {
			conn.alive = true;
			let frame: ClientFrame;
			try {
				frame = JSON.parse(data.toString());
			} catch {
				conn.send({ kind: "fatal", error: { code: "bad_request", message: "Invalid JSON" } });
				socket.close(4400, "invalid json");
				return;
			}
			if (!conn.authenticated) {
				if (frame.kind !== "hello" || typeof frame.token !== "string" || !tokensMatch(frame.token, config.token)) {
					conn.send({ kind: "fatal", error: { code: "unauthorized", message: "Invalid token" } });
					socket.close(4401, "unauthorized");
					return;
				}
				const mismatch = protocolMismatch(
					{ version: PROTOCOL_VERSION, min: MIN_PROTOCOL_VERSION },
					{ version: frame.protocolVersion, min: frame.minProtocolVersion ?? frame.protocolVersion },
				);
				if (mismatch) {
					conn.send({
						kind: "fatal",
						error: {
							code: "protocol_mismatch",
							mismatch,
							message: `Backend speaks protocol ${PROTOCOL_VERSION}, client ${frame.protocolVersion}`,
						},
					});
					socket.close(4426, "protocol mismatch");
					return;
				}
				clearTimeout(authTimer);
				conn.supportsAsk = Array.isArray(frame.capabilities) && frame.capabilities.includes("interaction.ask");
				conn.onAuthenticated();
				log.info(`client connected #${conn.id} (${frame.clientName})`);
				conn.send({
					kind: "welcome",
					protocolVersion: PROTOCOL_VERSION,
					environment: config.environment,
					minProtocolVersion: MIN_PROTOCOL_VERSION,
					instanceId,
					capabilities: [
						"browser.modes",
						"models.catalogRefresh",
						"models.maxThinking",
						"providers.builtinModels",
						"audio.transcribe",
						"audio.transcribe.services",
						"webSearch.services",
						"webSearch.codex",
						"heartbeat",
						"onboarding",
						"sessions.folderless",
						"packages.manage",
						"packages.search",
						"upload.chunked",
						"system.notifications",
						"interaction.ask",
						"interaction.tui",
						"editor.text",
						"ui.extensions",
						"ui.extensions.client",
						"ui.extensions.global",
						"fs.listDir.includeHidden",
						"fs.findFiles",
						"fs.search",
						"fs.tree.includeIgnored",
						"fs.manage",
						"fs.write",
						"subagents",
						"subagents.manage",
						"subagents.customize",
						"subagents.async",
						"planMode",
						"subagents.mention",
						"providers.account",
						"providers.multiAccount",
						"providers.accountPool",
						"providers.autoCheckin",
						"sessions.continue",
						"sessions.tree",
						"sessions.treeSummary",
						"sessions.contextBreakdown",
						"sessions.liveHttp",
						"sessions.skills",
						"sessions.reloadResources",
						"resources.manage",
						...optionalCapabilities,
						...(supportsCodexTools(registry.sandboxSupport) ? ["codex.exec", "codex.process"] : []),
						...(terminals.available ? ["terminal", "terminal.startDir", "terminal.rename"] : []),
					],
				});
				return;
			}
			if (frame.kind === "ping") {
				conn.send({ kind: "pong", nonce: frame.nonce });
				return;
			}
			if (frame.kind !== "request") return;
			void handleRequest(conn, frame);
		});

		socket.on("close", () => {
			clearTimeout(authTimer);
			conn.dispose();
			connections.delete(conn);
			if (conn.authenticated) log.info(`client disconnected #${conn.id}`);
		});
	});

	async function handleRequest(conn: Connection, frame: Extract<ClientFrame, { kind: "request" }>): Promise<void> {
		const handler = handlers[frame.method] as Handler<MethodName> | undefined;
		if (!handler) {
			log.warn("unknown rpc method", { connId: conn.id, reqId: frame.id, method: frame.method });
			conn.send({
				kind: "response",
				id: frame.id,
				ok: false,
				error: { code: "bad_request", message: `Unknown method: ${frame.method}` },
			});
			return;
		}
		const startedAt = Date.now();
		try {
			// Reads needed for reconnect/progress remain available during maintenance. Other session/config
			// operations reserve access through their async preflight, closing prompt/load races.
			const usesResources = PACKAGE_LOCK[frame.method] === "exclusive";
			const invoke = () => handler((frame.params ?? {}) as never, conn);
			const result = usesResources ? await registry.withPackageResources(invoke) : await invoke();
			log.debug("rpc ok", { connId: conn.id, reqId: frame.id, method: frame.method, ms: Date.now() - startedAt });
			conn.send({ kind: "response", id: frame.id, ok: true, result });
		} catch (error) {
			const code: ProtocolError["code"] =
				error instanceof RequestError ? error.code : error instanceof NotFoundError ? "not_found" : "internal";
			const message = error instanceof Error ? error.message : String(error);
			const ms = Date.now() - startedAt;
			if (code === "internal") {
				log.error("rpc failed", { connId: conn.id, reqId: frame.id, method: frame.method, code, ms, err: error });
			} else {
				log.debug("rpc rejected", { connId: conn.id, reqId: frame.id, method: frame.method, code, message, ms });
			}
			conn.send({ kind: "response", id: frame.id, ok: false, error: { code, message } });
		}
	}

	try {
		if (socketPath) await listenUnix(server, socketPath);
		else
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(config.port, config.host, () => resolve());
			});
	} catch (error) {
		wss.close();
		await terminals.dispose();
		await uploads.close();
		throw error;
	}

	const heartbeat = setInterval(() => {
		for (const conn of connections) {
			if (!conn.alive) {
				conn.socket.terminate();
				continue;
			}
			conn.alive = false;
			if (conn.socket.readyState === conn.socket.OPEN) conn.socket.ping();
		}
	}, 30_000);
	heartbeat.unref();

	const address = server.address();
	if (address && typeof address !== "string") config.port = address.port;

	const hostForUrl = config.host.includes(":") ? `[${config.host}]` : config.host;
	return {
		server,
		url: socketPath ? `unix:${socketPath}` : `ws://${hostForUrl}:${config.port}`,
		close: async () => {
			clearInterval(heartbeat);
			for (const conn of connections) conn.socket.terminate();
			wss.close();
			await terminals.dispose();
			await uploads.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
			if (socketPath) await removeSocket(socketPath);
		},
	};
}
