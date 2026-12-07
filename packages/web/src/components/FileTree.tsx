import { type DirEntry, isValidFileName } from "@argon/shared";
import { ChevronRight, FilePlus, Folder, FolderOpen, FolderPlus, Link2, ListCollapse, RotateCw } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { VList } from "virtua";
import { FileIcon } from "@/components/FileIcon";
import { Button } from "@/components/ui/button";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { addPathToComposer } from "@/lib/composer-insert";
import { setDraggedPath } from "@/lib/file-drag";
import { coalescer, watchFileTree } from "@/lib/file-tree-refresh";
import { basename } from "@/lib/format";
import { cn } from "@/lib/utils";
import { getClient, useApp } from "@/stores/app";
import { useDesktop } from "@/stores/desktop";
import { moveDrafts } from "@/stores/editor-drafts";
import { cwdPanel, useSidePanel } from "@/stores/side-panel";

type Dir =
	| { status: "loading"; entries?: DirEntry[] }
	| { status: "ready"; entries: DirEntry[]; truncated?: boolean }
	| { status: "error"; message: string };

interface Row {
	entry: DirEntry;
	depth: number;
	/** Path relative to the tree's root, `/`-separated (what a prompt references). */
	ref: string;
	expanded: boolean;
	dir?: Dir;
}

/**
 * The session cwd's files, loaded one directory at a time with fs.listDir (decisions D26). Expanded
 * directories are kept per cwd in the side-panel store; listings are kept while the tree is mounted.
 */
export function FileTree({ cwd }: { cwd: string }) {
	const { t } = useTranslation();
	const tree = useApp((s) => s.connection?.status === "connected" && s.connection.capabilities.includes("fs.tree"));
	const includeIgnored = useApp(
		(s) => s.connection?.status === "connected" && s.connection.capabilities.includes("fs.tree.includeIgnored"),
	);
	const expanded = useSidePanel((s) => cwdPanel(s, cwd).expanded);
	const setExpanded = useSidePanel((s) => s.setExpanded);
	const collapseAll = useSidePanel((s) => s.collapseAll);
	const openFile = useSidePanel((s) => s.openFile);
	const openFileHistory = useSidePanel((s) => s.openFileHistory);
	const pathMoved = useSidePanel((s) => s.pathMoved);
	const pathRemoved = useSidePanel((s) => s.pathRemoved);
	const setActiveTerminal = useSidePanel((s) => s.setActiveTerminal);
	const showTab = useSidePanel((s) => s.show);
	const terminalStartDir = useApp(
		(s) => s.connection?.status === "connected" && s.connection.capabilities.includes("terminal.startDir"),
	);
	const isLocalDesktop = useDesktop((s) => s.available && (!s.connections.length || s.activeId === "local"));
	const openLocalPath = useDesktop((s) => s.openLocalPath);
	const revealLocalPath = useDesktop((s) => s.revealLocalPath);
	const trashLocalPath = useDesktop((s) => s.trashLocalPath);
	// Like VS Code: the OS trash where there is one (local desktop), otherwise a permanent delete.
	const useTrash = useDesktop((s) => s.available && s.canTrash());
	const [dirs, setDirs] = useState<Record<string, Dir>>({});
	const [root, setRoot] = useState<string>();
	const [clipboard, setClipboard] = useState<{ mode: "cut" | "copy"; path: string; name: string }>();
	const [modal, setModal] = useState<
		| { kind: "newFile" | "newFolder"; dir: string }
		| { kind: "rename"; entry: DirEntry }
		| { kind: "delete"; entry: DirEntry }
	>();
	const [modalName, setModalName] = useState("");
	const [busy, setBusy] = useState(false);
	const connected = useApp((s) => s.connection?.status === "connected");

	const fetchDir = useCallback(
		async (path: string) => {
			setDirs((current) => ({
				...current,
				[path]: { status: "loading", entries: current[path]?.status === "ready" ? current[path].entries : undefined },
			}));
			try {
				const result = await getClient().request("fs.listDir", {
					path,
					dirsOnly: false,
					tree,
					...(includeIgnored ? { includeIgnored: true } : {}),
				});
				setDirs((current) => ({
					...current,
					[path]: { status: "ready", entries: result.entries, truncated: result.truncated },
				}));
			} catch (error) {
				setDirs((current) => ({
					...current,
					[path]: { status: "error", message: error instanceof Error ? error.message : String(error) },
				}));
			}
		},
		[tree, includeIgnored],
	);
	// One listing per directory at a time; a refresh that lands mid-request reruns once afterwards.
	const loader = useMemo(() => coalescer(fetchDir), [fetchDir]);
	const load = loader.run;

	// The root listing is requested by the cwd as given; entries under it carry backend paths.
	useEffect(() => {
		setDirs({});
		setRoot(cwd);
		load(cwd);
		return loader.reset;
	}, [cwd, load, loader]);

	// Load expanded directories restored from the store (switching back to this cwd).
	useEffect(() => {
		for (const path of expanded) if (!dirs[path]) load(path);
	}, [expanded, dirs, load]);

	// Read through a ref so expanding or collapsing a directory does not resubscribe (and refresh everything).
	const expandedRef = useRef(expanded);
	expandedRef.current = expanded;
	const refresh = useCallback(() => {
		load(cwd);
		for (const path of expandedRef.current) load(path);
	}, [cwd, load]);

	// Changes made through the file-management methods, by this client or another one.
	const dirsRef = useRef(dirs);
	dirsRef.current = dirs;
	useEffect(() => {
		if (!connected || !root) return;
		return getClient().onGlobalEvent((event) => {
			if (event.type !== "fs_changed") return;
			for (const dir of event.directories) if (dir === root || dirsRef.current[dir]) load(dir);
		});
	}, [connected, root, load]);

	useEffect(() => {
		if (!connected) return;
		return watchFileTree(getClient(), cwd, (id) => useApp.getState().sessionStates[id]?.cwd, refresh);
	}, [connected, cwd, refresh]);

	const rows = useMemo(() => {
		const out: Row[] = [];
		const open = new Set(expanded);
		const walk = (path: string, depth: number, prefix: string) => {
			const dir = dirs[path];
			const entries = dir && dir.status !== "error" ? (dir.entries ?? []) : [];
			for (const entry of entries) {
				const ref = prefix + entry.name;
				const isOpen = entry.isDir && open.has(entry.path);
				out.push({ entry, depth, ref, expanded: isOpen, dir: entry.isDir ? dirs[entry.path] : undefined });
				if (isOpen) walk(entry.path, depth + 1, `${ref}/`);
			}
		};
		if (root) walk(root, 0, "");
		return out;
	}, [dirs, expanded, root]);

	const rootDir = root ? dirs[root] : undefined;

	const joinPath = (dir: string, name: string) => {
		const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";
		return dir.endsWith("/") || dir.endsWith("\\") ? `${dir}${name}` : `${dir}${sep}${name}`;
	};

	const parentDir = (path: string) => {
		const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
		return idx > 0 ? path.slice(0, idx) : cwd;
	};

	const openCreateModal = (kind: "newFile" | "newFolder", dir: string) => {
		setModalName("");
		setModal({ kind, dir });
	};

	const openRenameModal = (entry: DirEntry) => {
		setModalName(entry.name);
		setModal({ kind: "rename", entry });
	};

	const copyText = (text: string) => {
		navigator.clipboard.writeText(text).then(
			() => toast(t("files.pathCopied")),
			() => toast.error(t("chat.copyFailed")),
		);
	};

	/** `name` in `dir`, or "name copy.ext", "name copy 2.ext"… when the loaded listing already has it. */
	const uniqueName = (dir: string, name: string) => {
		const listing = dirs[dir];
		const taken = new Set(listing && listing.status !== "error" ? (listing.entries ?? []).map((e) => e.name) : []);
		if (!taken.has(name)) return name;
		const dot = name.lastIndexOf(".");
		const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
		for (let i = 1; ; i++) {
			const candidate = `${stem} ${t("files.copySuffix")}${i > 1 ? ` ${i}` : ""}${ext}`;
			if (!taken.has(candidate)) return candidate;
		}
	};

	const handlePaste = async (targetDir: string) => {
		if (!clipboard) return;
		try {
			if (clipboard.mode === "cut") {
				const dest = joinPath(targetDir, clipboard.name);
				setClipboard(undefined);
				if (dest === clipboard.path) return;
				const { path } = await getClient().request("fs.rename", {
					from: clipboard.path,
					to: dest,
					operationId: operationId(),
				});
				pathMoved(cwd, clipboard.path, path);
				moveDrafts(cwd, clipboard.path, path);
			} else {
				// The backend picks the free name when it supports uniqueSuffix; the guess from the listing
				// keeps older backends working.
				await getClient().request("fs.copy", {
					from: clipboard.path,
					to: joinPath(targetDir, uniqueName(targetDir, clipboard.name)),
					uniqueSuffix: ` ${t("files.copySuffix")}`,
					operationId: operationId(),
				});
			}
			toast(t("files.pasted"));
			refresh();
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		}
	};

	const handleDownload = async (path: string) => {
		try {
			const res = await getClient().request("fs.downloadFile", { path });
			const bytes = Uint8Array.from(atob(res.data), (c) => c.charCodeAt(0));
			const blob = new Blob([bytes], { type: res.mimeType });
			const url = URL.createObjectURL(blob);
			const a = document.createElement("a");
			a.href = url;
			a.download = res.name;
			a.click();
			// Revoking right away can cancel the download in some browsers.
			setTimeout(() => URL.revokeObjectURL(url), 60_000);
			toast(t("files.downloaded"));
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		}
	};

	const addToChat = (row: Row) => {
		const added = addPathToComposer({
			path: row.entry.path,
			ref: row.ref,
			name: row.entry.name,
			isDir: row.entry.isDir,
		});
		if (!added) toast(t("files.noComposer"));
	};

	const openTerminalAt = async (dir: string) => {
		try {
			const info = await getClient().request("terminal.create", { cwd, cols: 80, rows: 24, startDir: dir });
			setActiveTerminal(cwd, info.terminalId);
			showTab("terminal");
		} catch (error) {
			toast.error(t("terminal.createFailed", { error: error instanceof Error ? error.message : String(error) }));
		}
	};

	const windowsPaths = cwd.includes("\\") && !cwd.includes("/");
	const nameError =
		modal && modal.kind !== "delete" && modalName.trim() && !isValidFileName(modalName.trim(), windowsPaths)
			? t("files.invalidName")
			: undefined;

	const submitModal = async () => {
		if (!modal || busy || nameError) return;
		setBusy(true);
		try {
			if (modal.kind === "newFile" || modal.kind === "newFolder") {
				const name = modalName.trim();
				if (!name) return;
				const target = joinPath(modal.dir, name);
				if (modal.kind === "newFile") {
					const { path } = await getClient().request("fs.createFile", { path: target, operationId: operationId() });
					setExpanded(cwd, modal.dir, true);
					openFile(cwd, { target: path, cwd, literal: true });
				} else {
					await getClient().request("fs.createDir", { path: target, operationId: operationId() });
					setExpanded(cwd, modal.dir, true);
				}
			} else if (modal.kind === "rename") {
				const name = modalName.trim();
				if (!name || name === modal.entry.name) {
					setModal(undefined);
					return;
				}
				const to = joinPath(parentDir(modal.entry.path), name);
				const { path } = await getClient().request("fs.rename", {
					from: modal.entry.path,
					to,
					operationId: operationId(),
				});
				pathMoved(cwd, modal.entry.path, path);
				moveDrafts(cwd, modal.entry.path, path);
				toast(t("files.renamed"));
			} else if (modal.kind === "delete") {
				if (useTrash) await trashLocalPath(modal.entry.path);
				else await getClient().request("fs.delete", { path: modal.entry.path, operationId: operationId() });
				pathRemoved(cwd, modal.entry.path);
				if (clipboard && under(clipboard.path, modal.entry.path)) setClipboard(undefined);
				toast(t(useTrash ? "files.trashed" : "files.deleted"));
			}
			setModal(undefined);
			refresh();
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex h-8 shrink-0 items-center gap-1 border-b pr-1.5 pl-3">
				<span className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground" title={cwd}>
					{basename(cwd)}
				</span>
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label={t("files.newFile")}
					title={t("files.newFile")}
					onClick={() => openCreateModal("newFile", cwd)}
				>
					<FilePlus />
				</Button>
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label={t("files.newFolder")}
					title={t("files.newFolder")}
					onClick={() => openCreateModal("newFolder", cwd)}
				>
					<FolderPlus />
				</Button>
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label={t("files.collapseAll")}
					title={t("files.collapseAll")}
					onClick={() => collapseAll(cwd)}
				>
					<ListCollapse />
				</Button>
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label={t("files.refresh")}
					title={t("files.refresh")}
					onClick={refresh}
				>
					<RotateCw />
				</Button>
			</div>
			<ContextMenu>
				<ContextMenuTrigger asChild>
					<div className="flex min-h-0 flex-1 flex-col">
						{!rootDir || (rootDir.status === "loading" && !rootDir.entries) ? (
							<p className="px-4 py-6 text-center text-sm text-muted-foreground">{t("common.loading")}</p>
						) : rootDir.status === "error" ? (
							<p className="px-4 py-6 text-center text-sm text-destructive">{rootDir.message}</p>
						) : rows.length === 0 ? (
							<p className="px-4 py-6 text-center text-sm text-muted-foreground">{t("files.emptyDir")}</p>
						) : (
							<VList className="flex-1 py-1 text-sm" role="tree" aria-label={t("files.tree")}>
								{rows.map((row) => (
									<TreeRow
										key={row.entry.path}
										row={row}
										onActivate={() => {
											if (row.entry.isDir) {
												setExpanded(cwd, row.entry.path, !row.expanded);
												if (!row.expanded && !row.dir) load(row.entry.path);
											} else {
												openFile(cwd, { target: row.entry.path, cwd, literal: true });
											}
										}}
										menu={
											<ContextMenuContent>
												{row.entry.isDir ? (
													<>
														<ContextMenuItem onSelect={() => openCreateModal("newFile", row.entry.path)}>
															{t("files.newFile")}
														</ContextMenuItem>
														<ContextMenuItem onSelect={() => openCreateModal("newFolder", row.entry.path)}>
															{t("files.newFolder")}
														</ContextMenuItem>
														{clipboard && (
															<ContextMenuItem onSelect={() => void handlePaste(row.entry.path)}>
																{t("files.paste")}
															</ContextMenuItem>
														)}
													</>
												) : (
													<>
														<ContextMenuItem
															onSelect={() => openFile(cwd, { target: row.entry.path, cwd, literal: true })}
														>
															{t("files.open")}
														</ContextMenuItem>
														<ContextMenuItem onSelect={() => openFileHistory(cwd, row.entry.path)}>
															{t("files.viewGitHistory")}
														</ContextMenuItem>
													</>
												)}
												<ContextMenuSeparator />
												<ContextMenuItem
													onSelect={() => setClipboard({ mode: "cut", path: row.entry.path, name: row.entry.name })}
												>
													{t("files.cut")}
												</ContextMenuItem>
												<ContextMenuItem
													onSelect={() => setClipboard({ mode: "copy", path: row.entry.path, name: row.entry.name })}
												>
													{t("files.copy")}
												</ContextMenuItem>
												<ContextMenuItem onSelect={() => openRenameModal(row.entry)}>
													{t("files.rename")}
												</ContextMenuItem>
												<ContextMenuItem
													variant="destructive"
													onSelect={() => setModal({ kind: "delete", entry: row.entry })}
												>
													{t("files.delete")}
												</ContextMenuItem>
												<ContextMenuSeparator />
												<ContextMenuItem onSelect={() => copyText(row.entry.path)}>
													{t("files.copyAbsolutePath")}
												</ContextMenuItem>
												<ContextMenuItem onSelect={() => copyText(row.ref)}>
													{t("files.copyRelativePath")}
												</ContextMenuItem>
												<ContextMenuSeparator />
												<ContextMenuItem onSelect={() => addToChat(row)}>{t("files.addToChat")}</ContextMenuItem>
												{terminalStartDir && (
													<ContextMenuItem
														onSelect={() =>
															void openTerminalAt(row.entry.isDir ? row.entry.path : parentDir(row.entry.path))
														}
													>
														{t("files.openInTerminal")}
													</ContextMenuItem>
												)}
												{(isLocalDesktop || !row.entry.isDir) && <ContextMenuSeparator />}
												{isLocalDesktop ? (
													<>
														<ContextMenuItem onSelect={() => void openLocalPath(row.entry.path)}>
															{t("files.openInSystem")}
														</ContextMenuItem>
														<ContextMenuItem onSelect={() => void revealLocalPath(row.entry.path)}>
															{t("files.revealInExplorer")}
														</ContextMenuItem>
													</>
												) : (
													!row.entry.isDir && (
														<ContextMenuItem onSelect={() => void handleDownload(row.entry.path)}>
															{t("files.download")}
														</ContextMenuItem>
													)
												)}
											</ContextMenuContent>
										}
									/>
								))}
							</VList>
						)}
					</div>
				</ContextMenuTrigger>
				<ContextMenuContent>
					<ContextMenuItem onSelect={() => openCreateModal("newFile", cwd)}>{t("files.newFile")}</ContextMenuItem>
					<ContextMenuItem onSelect={() => openCreateModal("newFolder", cwd)}>{t("files.newFolder")}</ContextMenuItem>
					{clipboard && <ContextMenuItem onSelect={() => void handlePaste(cwd)}>{t("files.paste")}</ContextMenuItem>}
					{terminalStartDir && (
						<ContextMenuItem onSelect={() => void openTerminalAt(cwd)}>{t("files.openInTerminal")}</ContextMenuItem>
					)}
					<ContextMenuSeparator />
					<ContextMenuItem onSelect={refresh}>{t("files.refresh")}</ContextMenuItem>
				</ContextMenuContent>
			</ContextMenu>
			{rootDir?.status === "ready" && rootDir.truncated && (
				<p className="shrink-0 border-t px-3 py-1 text-xs text-muted-foreground">{t("files.dirTruncated")}</p>
			)}
			<Dialog open={!!modal} onOpenChange={(open) => !open && setModal(undefined)}>
				<DialogContent className="sm:max-w-sm">
					<DialogHeader>
						<DialogTitle>
							{modal?.kind === "newFile"
								? t("files.newFile")
								: modal?.kind === "newFolder"
									? t("files.newFolder")
									: modal?.kind === "rename"
										? t("files.rename")
										: modal?.kind === "delete"
											? t(useTrash ? "files.trashConfirmTitle" : "files.deleteConfirmTitle", { name: modal.entry.name })
											: ""}
						</DialogTitle>
						{modal?.kind === "delete" && (
							<DialogDescription>
								{t(useTrash ? "files.trashConfirmDesc" : "files.deleteConfirmDesc", { name: modal.entry.name })}
							</DialogDescription>
						)}
					</DialogHeader>
					{modal && modal.kind !== "delete" && (
						<Input
							autoFocus
							value={modalName}
							onChange={(e) => setModalName(e.target.value)}
							placeholder={t("files.namePlaceholder")}
							aria-invalid={!!nameError}
							onKeyDown={(e) => {
								if (e.key === "Enter" && !e.nativeEvent.isComposing) {
									e.preventDefault();
									void submitModal();
								}
							}}
						/>
					)}
					{nameError && <p className="-mt-2 text-xs text-destructive">{nameError}</p>}
					<DialogFooter>
						<Button variant="outline" onClick={() => setModal(undefined)} disabled={busy}>
							{t("common.cancel")}
						</Button>
						<Button
							variant={modal?.kind === "delete" ? "destructive" : "default"}
							onClick={() => void submitModal()}
							disabled={busy || (modal?.kind !== "delete" && (!modalName.trim() || !!nameError))}
						>
							{modal?.kind === "delete"
								? t(useTrash ? "files.confirmTrash" : "files.confirmDelete")
								: modal?.kind === "rename"
									? t("files.rename")
									: t("files.create")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}

function TreeRow({ row, onActivate, menu }: { row: Row; onActivate: () => void; menu: ReactNode }) {
	const { t } = useTranslation();
	const { entry, depth, expanded, dir } = row;
	const DirIcon = expanded ? FolderOpen : Folder;
	return (
		<>
			<ContextMenu>
				<ContextMenuTrigger asChild>
					<button
						type="button"
						role="treeitem"
						aria-expanded={entry.isDir ? expanded : undefined}
						title={row.ref}
						draggable
						onDragStart={(e) =>
							setDraggedPath(e.dataTransfer, { path: entry.path, ref: row.ref, name: entry.name, isDir: entry.isDir })
						}
						onClick={onActivate}
						className="flex h-6 w-full items-center gap-1 pr-2 text-left hover:bg-muted focus-visible:bg-muted focus-visible:outline-none data-[state=open]:bg-muted"
						style={{ paddingLeft: `${0.5 + depth * 0.875}rem` }}
					>
						<ChevronRight
							className={cn(
								"size-3.5 shrink-0 text-muted-foreground transition-transform",
								!entry.isDir && "invisible",
								expanded && "rotate-90",
							)}
						/>
						{entry.isDir ? (
							<DirIcon className="size-4 shrink-0 text-muted-foreground" />
						) : (
							<FileIcon name={entry.name} className="size-4 shrink-0" />
						)}
						<span className={cn("min-w-0 truncate", entry.ignored && "text-muted-foreground")}>{entry.name}</span>
						{entry.isSymlink && (
							<Link2 className="size-3 shrink-0 text-muted-foreground" aria-label={t("files.symlink")} />
						)}
						{expanded && dir?.status === "loading" && !dir.entries && (
							<span className="ml-auto shrink-0 text-xs text-muted-foreground">{t("common.loading")}</span>
						)}
					</button>
				</ContextMenuTrigger>
				{menu}
			</ContextMenu>
			{expanded && dir?.status === "error" && (
				<p
					className="truncate py-0.5 pr-2 text-xs text-destructive"
					style={{ paddingLeft: `${2.25 + (depth + 1) * 0.875}rem` }}
					title={dir.message}
				>
					{dir.message}
				</p>
			)}
			{expanded && dir?.status === "ready" && dir.truncated && (
				<p
					className="py-0.5 pr-2 text-xs text-muted-foreground"
					style={{ paddingLeft: `${2.25 + (depth + 1) * 0.875}rem` }}
				>
					{t("files.dirTruncated")}
				</p>
			)}
		</>
	);
}

/** Client-generated id that makes a retried file operation run once (see fs.manage in the protocol). */
function operationId(): string {
	return crypto.randomUUID();
}

function under(candidate: string, path: string): boolean {
	return candidate === path || candidate.startsWith(`${path}/`) || candidate.startsWith(`${path}\\`);
}
