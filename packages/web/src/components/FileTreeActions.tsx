import {
	type AgentClient,
	AgentClientError,
	canOpenInDefaultApp,
	type DirEntry,
	type FileMutation,
	type FileMutationResult,
	isValidFileName,
} from "@argon/shared";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { create } from "zustand";
import { fileReference } from "@/components/Attachments";
import { Button } from "@/components/ui/button";
import { ContextMenuContent, ContextMenuItem, ContextMenuSeparator } from "@/components/ui/context-menu";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { backendPathSuffix } from "@/lib/backend-path";
import { insertIntoComposer } from "@/lib/composer-insert";
import { getClient, useApp } from "@/stores/app";
import { useDesktop } from "@/stores/desktop";
import { moveDrafts } from "@/stores/editor-drafts";
import { useSidePanel } from "@/stores/side-panel";

export interface FileTreeTarget {
	entry: DirEntry;
	parent: string;
	ref: string;
	expanded: boolean;
}

interface FileClipboard {
	client: AgentClient;
	instanceId?: string;
	entry: DirEntry;
	parent: string;
	cwd: string;
	kind: "copy" | "move";
}

const useFileClipboard = create<{ value?: FileClipboard }>(() => ({}));

type Edit = { kind: "rename"; target: FileTreeTarget } | { kind: "create"; directory: string; isDir: boolean };

type Confirmation =
	| {
			kind: "conflict";
			operation: Extract<FileMutation, { directory: string; path: string }>;
			name: string;
			clipboard?: FileClipboard;
	  }
	| { kind: "delete"; target: FileTreeTarget; version: string; isDir: boolean; trash: boolean; failure?: string };

function currentClient(): AgentClient | undefined {
	try {
		return getClient();
	} catch {
		return undefined;
	}
}

function uncertain(error: unknown): boolean {
	return error instanceof AgentClientError && (error.code === "disconnected" || error.code === "timeout");
}

async function mutation(
	client: AgentClient,
	cwd: string,
	operation: FileMutation,
	unknown: string,
): Promise<FileMutationResult> {
	const operationId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	const instance = client.connection.status === "connected" ? client.connection.instanceId : undefined;
	try {
		return await client.request("fs.mutate", { cwd, operationId, operation });
	} catch (error) {
		if (!uncertain(error)) throw error;
	}
	while (currentClient() === client) {
		const state = client.connection;
		if (state.status === "failed") break;
		if (state.status === "connected") {
			if (state.instanceId !== instance) break;
			try {
				const receipt = await client.request("fs.mutationStatus", { operationId });
				if (receipt.status === "unknown") break;
				if (receipt.status === "done") return receipt.result;
				if (receipt.status === "failed") throw new AgentClientError(receipt.error);
			} catch (error) {
				if (!uncertain(error)) throw error;
			}
		}
		await new Promise((resolve) => window.setTimeout(resolve, 1200));
	}
	throw new Error(unknown);
}

export function useFileTreeActions({
	cwd,
	refresh,
	expand,
	select,
	restoreFocus,
}: {
	cwd: string;
	refresh: (directories: string[]) => void;
	expand: (path: string) => void;
	select: (path: string | undefined) => void;
	restoreFocus: () => void;
}) {
	const { t } = useTranslation();
	const root = cwd;
	const connection = useApp((state) => state.connection);
	const activeId = useDesktop((state) => state.activeId);
	const native =
		activeId === "local" && connection?.status === "connected" ? window.argonDesktop?.projectFiles : undefined;
	const manage = connection?.status === "connected" && connection.capabilities.includes("fs.mutations");
	const terminals = connection?.status === "connected" && connection.capabilities.includes("terminal");
	const windows = connection?.status === "connected" && connection.environment.platform === "win32";
	const clipboard = useFileClipboard((state) => state.value);
	const canPaste =
		manage && !!clipboard && clipboard.client === currentClient() && clipboard.instanceId === connection.instanceId;
	const [edit, setEdit] = useState<Edit>();
	const [editVersion, setEditVersion] = useState(0);
	const editAfterMenu = useRef<Edit | undefined>(undefined);
	const [confirmation, setConfirmation] = useState<Confirmation>();
	const [busy, setBusy] = useState(false);
	const inFlight = useRef(false);

	const run = async (action: () => Promise<void>) => {
		if (inFlight.current) return false;
		inFlight.current = true;
		setBusy(true);
		try {
			await action();
			return true;
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
			return false;
		} finally {
			inFlight.current = false;
			setBusy(false);
		}
	};

	const settle = (result: FileMutationResult) => {
		if (result.previousPath) {
			if (result.path) {
				for (const panelCwd of Object.keys(useSidePanel.getState().byCwd)) {
					moveDrafts(panelCwd, result.previousPath, result.path);
				}
			}
			useSidePanel.getState().applyFileChange(result.previousPath, result.path, windows);
			const stored = useFileClipboard.getState().value;
			if (
				stored &&
				stored.client === currentClient() &&
				backendPathSuffix(result.previousPath, stored.entry.path, windows) !== undefined
			) {
				useFileClipboard.setState({ value: undefined });
			}
		}
		refresh(result.directories);
		select(result.path);
	};

	const execute = async (operation: FileMutation) => {
		const client = getClient();
		let progress: ReturnType<typeof toast.loading> | undefined;
		const indicator = window.setTimeout(() => {
			progress = toast.loading(t("files.actions.working"));
		}, 400);
		try {
			const result = await mutation(client, cwd, operation, t("files.actions.unknown"));
			if (client === currentClient()) {
				settle(result);
				if (operation.kind === "create" && !operation.isDir && result.path) {
					useSidePanel.getState().openFile(cwd, { target: result.path, cwd, literal: true });
				}
			}
		} finally {
			window.clearTimeout(indicator);
			if (progress !== undefined) toast.dismiss(progress);
		}
	};

	const stage = (target: FileTreeTarget, kind: FileClipboard["kind"]) => {
		if (!manage) return;
		useFileClipboard.setState({
			value: {
				cwd,
				client: getClient(),
				instanceId: connection.instanceId,
				entry: target.entry,
				parent: target.parent,
				kind,
			},
		});
	};

	const transfer = (
		operation: Extract<FileMutation, { directory: string; path: string }>,
		name: string,
		stored?: FileClipboard,
	) =>
		void run(async () => {
			try {
				await execute(operation);
				if (operation.directory !== root) expand(operation.directory);
				if (operation.kind === "move" && stored === useFileClipboard.getState().value) {
					useFileClipboard.setState({ value: undefined });
				}
			} catch (error) {
				if (!operation.keepBoth && error instanceof AgentClientError && error.code === "conflict") {
					setConfirmation({ kind: "conflict", operation, name, clipboard: stored });
					return;
				}
				throw error;
			}
		});

	const paste = (directory: string) => {
		if (!canPaste || !clipboard) return;
		// Pasting a selected folder onto itself duplicates it next to the original, like VS Code.
		const destination =
			backendPathSuffix(clipboard.entry.path, directory, windows) === "" ? clipboard.parent : directory;
		transfer(
			{
				kind: clipboard.kind,
				path: clipboard.entry.path,
				directory: destination,
				sourceCwd: clipboard.cwd,
				keepBoth: clipboard.kind === "copy",
			},
			clipboard.entry.name,
			clipboard,
		);
	};

	const startDelete = (target: FileTreeTarget) =>
		void run(async () => {
			const result = await getClient().request("fs.statEntry", { cwd, path: target.entry.path });
			setConfirmation({ kind: "delete", target, ...result, trash: !!native });
		});

	const confirm = () => {
		const action = confirmation;
		if (!action || !manage) return;
		setConfirmation(undefined);
		if (action.kind === "conflict") {
			transfer({ ...action.operation, keepBoth: true }, action.name, action.clipboard);
			return;
		}
		void run(async () => {
			const { target, version } = action;
			if (action.trash && native) {
				const client = getClient();
				try {
					await native.trash(cwd, target.entry.path, version);
				} catch (error) {
					setConfirmation({ ...action, trash: false, failure: error instanceof Error ? error.message : String(error) });
					return;
				}
				if (client === currentClient()) {
					settle({ previousPath: target.entry.path, directories: [target.parent] });
					void client.request("fs.invalidate", { cwd, directory: target.parent }).catch(() => {});
				}
				return;
			}
			if (!action.trash) await execute({ kind: "delete", path: target.entry.path, version });
		});
	};

	const startEdit = (value: Edit) => {
		if (!manage || inFlight.current) return;
		if (value.kind === "create" && value.directory !== root) expand(value.directory);
		setEditVersion((version) => version + 1);
		setEdit(value);
	};

	const finishEdit = async (name: string, refocus: boolean) => {
		if (!edit || !manage || inFlight.current || !isValidFileName(name, windows)) return false;
		if (edit.kind === "rename" && name === edit.target.entry.name) {
			setEdit(undefined);
			if (refocus) restoreFocus();
			return true;
		}
		return run(async () => {
			const operation: FileMutation =
				edit.kind === "rename" ? { kind: "rename", path: edit.target.entry.path, name } : { ...edit, name };
			await execute(operation);
			setEdit((current) => (current === edit ? undefined : current));
			if (refocus) restoreFocus();
		});
	};

	const terminal = (directory: string) =>
		void run(async () => {
			const client = getClient();
			const info = await client.request("terminal.create", {
				cwd,
				cols: 80,
				rows: 24,
				...(directory !== root ? { startDir: directory } : {}),
			});
			if (client !== currentClient()) return;
			const panel = useSidePanel.getState();
			panel.setActiveTerminal(cwd, info.terminalId);
			panel.show("terminal");
		});

	const download = (path: string) =>
		void run(async () => {
			const result = await getClient().request("fs.downloadFile", { path });
			const bytes = Uint8Array.from(atob(result.data), (c) => c.charCodeAt(0));
			const url = URL.createObjectURL(new Blob([bytes], { type: result.mimeType }));
			const link = document.createElement("a");
			link.href = url;
			link.download = result.name;
			link.click();
			window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
		});

	const copyPath = (path: string) =>
		void run(async () => {
			if (!navigator.clipboard) throw new Error(t("chat.copyFailed"));
			await navigator.clipboard.writeText(path);
			toast(t("files.pathCopied"));
		});

	const keyDown = (event: KeyboardEvent<HTMLElement>, target?: FileTreeTarget) => {
		if (event.nativeEvent.isComposing) return;
		if (event.key === "Escape" && clipboard?.kind === "move") {
			event.preventDefault();
			event.stopPropagation();
			useFileClipboard.setState({ value: undefined });
			return;
		}
		if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
			event.preventDefault();
			const rect = event.currentTarget.getBoundingClientRect();
			event.currentTarget.dispatchEvent(
				new MouseEvent("contextmenu", {
					bubbles: true,
					cancelable: true,
					clientX: rect.left + 12,
					clientY: rect.bottom,
				}),
			);
			return;
		}
		if (!manage || busy || event.repeat) return;
		const key = event.key.toLowerCase();
		const modifier = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
		if (modifier && key === "v" && canPaste) {
			event.preventDefault();
			paste(target ? (target.entry.isDir ? target.entry.path : target.parent) : root);
		} else if (target && modifier && (key === "c" || key === "x")) {
			event.preventDefault();
			stage(target, key === "c" ? "copy" : "move");
		} else if (target && event.key === "F2") {
			event.preventDefault();
			startEdit({ kind: "rename", target });
		} else if (target && event.key === "Delete") {
			event.preventDefault();
			startDelete(target);
		}
	};

	const menu = (target: FileTreeTarget | undefined, activate: () => void) => {
		const entry = target?.entry;
		const directory = target ? (target.entry.isDir ? target.entry.path : target.parent) : root;
		const onOpen = native && entry && !entry.isSymlink && canOpenInDefaultApp(entry.name, entry.isDir);
		return (
			<ContextMenuContent
				onKeyDown={(event) => {
					if (event.key === "Escape") event.stopPropagation();
				}}
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					// Mount the input once the menu releases focus so its first blur can finish editing.
					const next = editAfterMenu.current;
					editAfterMenu.current = undefined;
					if (next) startEdit(next);
					else restoreFocus();
				}}
			>
				{target && entry && (
					<>
						<ContextMenuItem onSelect={activate}>
							{t(
								entry.isDir
									? target.expanded
										? "files.actions.collapseFolder"
										: "files.actions.expandFolder"
									: "files.actions.open",
							)}
						</ContextMenuItem>
						{!entry.isDir && (
							<>
								{connection?.status === "connected" && connection.capabilities.includes("git") && (
									<ContextMenuItem onSelect={() => useSidePanel.getState().openFileHistory(cwd, entry.path)}>
										{t("files.viewGitHistory")}
									</ContextMenuItem>
								)}
								{!native && connection?.status === "connected" && connection.capabilities.includes("fs.manage") && (
									<ContextMenuItem disabled={busy} onSelect={() => download(entry.path)}>
										{t("files.download")}
									</ContextMenuItem>
								)}
							</>
						)}
						{onOpen && (
							<ContextMenuItem
								disabled={busy}
								onSelect={() =>
									void run(async () => {
										await native.open(cwd, entry.path);
									})
								}
							>
								{t("files.actions.defaultApp")}
							</ContextMenuItem>
						)}
						{native && (
							<ContextMenuItem disabled={busy} onSelect={() => void run(() => native.reveal(cwd, entry.path))}>
								{t("files.actions.reveal")}
							</ContextMenuItem>
						)}
						<ContextMenuItem onSelect={() => insertIntoComposer(`${fileReference(target.ref)} `)}>
							{t("files.actions.addToChat")}
						</ContextMenuItem>
						<ContextMenuItem disabled={busy} onSelect={() => copyPath(entry.path)}>
							{t("files.copyPath")}
						</ContextMenuItem>
						<ContextMenuItem disabled={busy} onSelect={() => copyPath(target.ref)}>
							{t("files.actions.copyRelative")}
						</ContextMenuItem>
						<ContextMenuSeparator />
					</>
				)}
				{manage && (
					<>
						{(!entry || entry.isDir) && (
							<>
								<ContextMenuItem
									disabled={busy}
									onSelect={() => {
										editAfterMenu.current = { kind: "create", directory, isDir: false };
									}}
								>
									{t("files.actions.newFile")}
								</ContextMenuItem>
								<ContextMenuItem
									disabled={busy}
									onSelect={() => {
										editAfterMenu.current = { kind: "create", directory, isDir: true };
									}}
								>
									{t("files.actions.newFolder")}
								</ContextMenuItem>
							</>
						)}
						{target && (
							<>
								<ContextMenuItem disabled={busy} onSelect={() => stage(target, "move")}>
									{t("files.actions.cut")}
								</ContextMenuItem>
								<ContextMenuItem disabled={busy} onSelect={() => stage(target, "copy")}>
									{t("files.actions.copy")}
								</ContextMenuItem>
							</>
						)}
						{(!entry || entry.isDir) && (
							<ContextMenuItem disabled={busy || !canPaste} onSelect={() => paste(directory)}>
								{t("files.actions.paste")}
							</ContextMenuItem>
						)}
						{target && entry && (
							<>
								<ContextMenuItem
									disabled={busy}
									onSelect={() =>
										transfer({ kind: "copy", path: entry.path, directory: target.parent, keepBoth: true }, entry.name)
									}
								>
									{t("files.actions.duplicate")}
								</ContextMenuItem>
								<ContextMenuItem
									disabled={busy}
									onSelect={() => {
										editAfterMenu.current = { kind: "rename", target };
									}}
								>
									{t("files.actions.rename")}
								</ContextMenuItem>
							</>
						)}
						<ContextMenuSeparator />
					</>
				)}
				{terminals && (manage || directory === root) && (
					<ContextMenuItem disabled={busy} onSelect={() => terminal(directory)}>
						{t(entry && !entry.isDir ? "files.actions.terminalParent" : "files.actions.terminal")}
					</ContextMenuItem>
				)}
				{(!entry || entry.isDir) && (
					<ContextMenuItem onSelect={() => refresh([directory])}>{t("files.refresh")}</ContextMenuItem>
				)}
				{manage && target && (
					<ContextMenuItem variant="destructive" disabled={busy} onSelect={() => startDelete(target)}>
						{t(native ? "files.actions.trash" : "files.actions.delete")}
					</ContextMenuItem>
				)}
			</ContextMenuContent>
		);
	};

	const conflict = confirmation?.kind === "conflict";
	const trash = confirmation?.kind === "delete" && confirmation.trash;
	const confirmLabel = conflict ? "keepBoth" : trash ? "trash" : "delete";
	const dialog = (
		<Dialog
			open={!!confirmation}
			onOpenChange={(open) => {
				if (!open) setConfirmation(undefined);
			}}
		>
			<DialogContent
				onKeyDown={(event) => event.stopPropagation()}
				onCloseAutoFocus={(event) => {
					event.preventDefault();
					restoreFocus();
				}}
			>
				<DialogHeader>
					<DialogTitle>
						{t(
							conflict
								? "files.actions.conflictTitle"
								: trash
									? "files.actions.trashTitle"
									: "files.actions.deleteTitle",
						)}
					</DialogTitle>
					<DialogDescription>
						{conflict
							? t("files.actions.conflictDescription", { name: confirmation.name })
							: confirmation?.kind === "delete" &&
								t(trash ? "files.actions.trashDescription" : "files.actions.deleteDescription", {
									name: confirmation.target.entry.name,
								})}
						{confirmation?.kind === "delete" && confirmation.isDir && <> {t("files.actions.folderContents")}</>}
					</DialogDescription>
					{confirmation?.kind === "delete" && confirmation.failure && (
						<p className="text-sm text-destructive">
							{t("files.actions.trashFailed", { error: confirmation.failure })}
						</p>
					)}
				</DialogHeader>
				<DialogFooter>
					<Button variant="outline" onClick={() => setConfirmation(undefined)}>
						{t("common.cancel")}
					</Button>
					<Button variant={conflict ? "default" : "destructive"} onClick={confirm} disabled={!manage || busy}>
						{t(`files.actions.${confirmLabel}`)}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);

	const input = (depth: number) =>
		edit && (
			<FileNameInput
				key={editVersion}
				edit={edit}
				depth={depth}
				busy={busy || !manage}
				windows={windows}
				submit={finishEdit}
				cancel={(refocus) => {
					setEdit(undefined);
					if (refocus) restoreFocus();
				}}
			/>
		);

	return {
		create: (isDir: boolean, target?: FileTreeTarget) =>
			startEdit({
				kind: "create",
				directory: target ? (target.entry.isDir ? target.entry.path : target.parent) : root,
				isDir,
			}),
		busy,
		menu,
		dialog,
		edit,
		input,
		keyDown,
		cutPath: canPaste && clipboard?.kind === "move" ? clipboard.entry.path : undefined,
	};
}

function FileNameInput({
	edit,
	depth,
	busy,
	windows,
	submit,
	cancel,
}: {
	edit: Edit;
	depth: number;
	busy: boolean;
	windows: boolean;
	submit: (name: string, refocus: boolean) => Promise<boolean>;
	cancel: (refocus: boolean) => void;
}) {
	const { t } = useTranslation();
	const entry = edit.kind === "rename" ? edit.target.entry : undefined;
	const [name, setName] = useState(entry?.name ?? "");
	const [attempted, setAttempted] = useState(false);
	const finished = useRef(false);
	const inputRef = useRef<HTMLInputElement>(null);
	const blurTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const errorId = useId();
	const invalid = !isValidFileName(name, windows);
	const showError = invalid && (attempted || name.length > 0);
	useEffect(() => {
		finished.current = false;
		const input = inputRef.current;
		if (input) {
			input.focus();
			const value = entry?.name ?? "";
			const dot = entry && !entry.isDir ? value.lastIndexOf(".") : -1;
			input.setSelectionRange(0, dot > 0 ? dot : value.length);
		}
		return () => {
			finished.current = true;
			clearTimeout(blurTimer.current);
		};
	}, [entry]);
	const finish = async (value: string, refocus: boolean) => {
		if (busy || finished.current) return;
		if (!isValidFileName(value, windows)) {
			if (refocus) setAttempted(true);
			else {
				finished.current = true;
				cancel(false);
			}
			return;
		}
		finished.current = true;
		if (!(await submit(value, refocus))) {
			finished.current = false;
			if (refocus) inputRef.current?.focus();
			else cancel(false);
		}
	};
	const label = t(
		edit.kind === "rename" ? "files.actions.rename" : edit.isDir ? "files.actions.newFolder" : "files.actions.newFile",
	);
	return (
		<div className="flex flex-col pr-2" style={{ paddingLeft: `${1.5 + depth * 0.875}rem` }}>
			<Input
				ref={inputRef}
				aria-label={label}
				aria-invalid={showError || undefined}
				aria-describedby={showError ? errorId : undefined}
				placeholder={label}
				className="h-6 px-1 py-0 text-sm"
				value={name}
				readOnly={busy}
				onChange={(event) => setName(event.target.value)}
				onContextMenu={(event) => event.stopPropagation()}
				onBlur={(event) => {
					const input = event.currentTarget;
					clearTimeout(blurTimer.current);
					if (event.relatedTarget) {
						// Finish before the destination's click can start another edit and discard this name.
						void finish(input.value, false);
						return;
					}
					blurTimer.current = setTimeout(() => {
						// Window blur and the input's own context menu keep DOM focus on the input.
						if (input.ownerDocument.activeElement !== input) void finish(input.value, false);
					}, 0);
				}}
				onKeyDown={(event) => {
					event.stopPropagation();
					if (event.nativeEvent.isComposing || busy) return;
					if (event.key === "Escape") {
						event.preventDefault();
						finished.current = true;
						cancel(true);
					}
					if (event.key === "Enter") {
						event.preventDefault();
						void finish(name, true);
					}
				}}
			/>
			{showError && (
				<p id={errorId} role="alert" className="py-0.5 text-xs text-destructive">
					{t("files.actions.invalidName")}
				</p>
			)}
		</div>
	);
}
