import type { DirEntry } from "@argon/shared";
import { ChevronRight, Ellipsis, FilePlus, Folder, FolderOpen, FolderPlus, ListCollapse, RotateCw } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { VList } from "virtua";
import { FileIcon } from "@/components/FileIcon";
import { type FileTreeTarget, useFileTreeActions } from "@/components/FileTreeActions";
import { LegacyFileTree } from "@/components/LegacyFileTree";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import { setDraggedPath } from "@/lib/file-drag";
import { coalescer, watchFileTree } from "@/lib/file-tree-refresh";
import { basename } from "@/lib/format";
import { cn } from "@/lib/utils";
import { getClient, useApp } from "@/stores/app";
import { cwdPanel, useSidePanel } from "@/stores/side-panel";

type Dir =
	| { status: "loading"; entries?: DirEntry[] }
	| { status: "ready"; entries: DirEntry[]; truncated?: boolean }
	| { status: "error"; message: string };

interface Row extends FileTreeTarget {
	depth: number;
	dir?: Dir;
}

/**
 * The session cwd's files, loaded one directory at a time with fs.listDir (decisions D26). Expanded
 * directories are kept per cwd in the side-panel store; listings are kept while the tree is mounted.
 */
export function FileTree({ cwd }: { cwd: string }) {
	const mutations = useApp(
		(s) => s.connection?.status === "connected" && s.connection.capabilities.includes("fs.mutations"),
	);
	return mutations ? <ManagedFileTree key={cwd} cwd={cwd} /> : <LegacyFileTree key={cwd} cwd={cwd} />;
}

function ManagedFileTree({ cwd }: { cwd: string }) {
	const { t } = useTranslation();
	const tree = useApp((s) => s.connection?.status === "connected" && s.connection.capabilities.includes("fs.tree"));
	const includeIgnored = useApp(
		(s) => s.connection?.status === "connected" && s.connection.capabilities.includes("fs.tree.includeIgnored"),
	);
	const expanded = useSidePanel((s) => cwdPanel(s, cwd).expanded);
	const setExpanded = useSidePanel((s) => s.setExpanded);
	const collapseAll = useSidePanel((s) => s.collapseAll);
	const openFile = useSidePanel((s) => s.openFile);
	const [dirs, setDirs] = useState<Record<string, Dir>>({});
	const [root, setRoot] = useState<string>();
	const [selected, setSelected] = useState<string>();
	const [menuTarget, setMenuTarget] = useState<Row>();
	const treeRef = useRef<HTMLDivElement>(null);
	const menuTrigger = useRef<HTMLButtonElement>(null);
	const focusPath = useRef<string | undefined>(undefined);
	const pendingFocus = useRef(false);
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
				out.push({
					entry,
					parent: path,
					depth,
					ref,
					expanded: isOpen,
					dir: entry.isDir ? dirs[entry.path] : undefined,
				});
				if (isOpen) walk(entry.path, depth + 1, `${ref}/`);
			}
		};
		if (root) walk(root, 0, "");
		return out;
	}, [dirs, expanded, root]);

	const activate = (row: Row) => {
		pendingFocus.current = false;
		focusPath.current = row.entry.path;
		setSelected(row.entry.path);
		if (row.entry.isDir) {
			setExpanded(cwd, row.entry.path, !row.expanded);
			if (!row.expanded && !row.dir) load(row.entry.path);
		} else {
			openFile(cwd, { target: row.entry.path, cwd, literal: true });
		}
	};
	const restoreFocus = useCallback(() => {
		pendingFocus.current = true;
		requestAnimationFrame(() => {
			if (!pendingFocus.current) return;
			if (!treeRef.current || document.activeElement?.closest("input, textarea, [contenteditable], [role=dialog]")) {
				pendingFocus.current = false;
				return;
			}
			const row = Array.from(treeRef.current.querySelectorAll<HTMLButtonElement>("[data-file-path]")).find(
				(button) => button.dataset.filePath === focusPath.current,
			);
			(row ?? menuTrigger.current)?.focus({ preventScroll: true });
			// A successful mutation refreshes asynchronously; focus its row once it is listed.
			if (row || !focusPath.current) pendingFocus.current = false;
		});
	}, []);
	useEffect(() => {
		if (rows.length && pendingFocus.current) restoreFocus();
	}, [rows, restoreFocus]);
	const actions = useFileTreeActions({
		cwd,
		refresh: (paths) => {
			for (const path of paths) load(path);
		},
		expand: (path) => setExpanded(cwd, path, true),
		select: (path) => {
			focusPath.current = path;
			setSelected(path);
		},
		restoreFocus,
	});
	const createIn = actions.edit?.kind === "create" ? actions.edit.directory : undefined;
	const renamePath = actions.edit?.kind === "rename" ? actions.edit.target.entry.path : undefined;
	const rootDir = root ? dirs[root] : undefined;
	const selectedRow = rows.find((row) => row.entry.path === selected);

	return (
		<ContextMenu>
			<ContextMenuTrigger
				asChild
				onContextMenu={(event) => {
					pendingFocus.current = false;
					const element =
						event.target instanceof Element ? event.target.closest<HTMLButtonElement>("[data-file-path]") : null;
					const row = rows.find((item) => item.entry.path === element?.dataset.filePath);
					setMenuTarget(row);
					focusPath.current = row?.entry.path;
					setSelected(focusPath.current);
					(element ?? menuTrigger.current)?.focus({ preventScroll: true });
				}}
			>
				<div
					ref={treeRef}
					className="flex min-h-0 flex-1 flex-col"
					onPointerDownCapture={() => {
						pendingFocus.current = false;
					}}
				>
					<div className="flex h-8 shrink-0 items-center gap-1 border-b pr-1.5 pl-3">
						<span className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground" title={cwd}>
							{basename(cwd)}
						</span>
						<Button
							variant="ghost"
							size="icon-xs"
							aria-label={t("files.newFile")}
							title={t("files.newFile")}
							disabled={actions.busy}
							onClick={() => actions.create(false, selectedRow)}
						>
							<FilePlus />
						</Button>
						<Button
							variant="ghost"
							size="icon-xs"
							aria-label={t("files.newFolder")}
							title={t("files.newFolder")}
							disabled={actions.busy}
							onClick={() => actions.create(true, selectedRow)}
						>
							<FolderPlus />
						</Button>
						<Button
							ref={menuTrigger}
							variant="ghost"
							size="icon-xs"
							aria-label={t("files.actions.menu")}
							aria-haspopup="menu"
							title={t("files.actions.menu")}
							onKeyDown={(event) => actions.keyDown(event)}
							onClick={(event) => {
								const rect = event.currentTarget.getBoundingClientRect();
								event.currentTarget.dispatchEvent(
									new MouseEvent("contextmenu", {
										bubbles: true,
										cancelable: true,
										clientX: rect.left,
										clientY: rect.bottom,
									}),
								);
							}}
						>
							<Ellipsis />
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
					{createIn === cwd && actions.input(0)}
					{!rootDir || (rootDir.status === "loading" && !rootDir.entries) ? (
						<p className="px-4 py-6 text-center text-sm text-muted-foreground">{t("common.loading")}</p>
					) : rootDir.status === "error" ? (
						<p className="px-4 py-6 text-center text-sm text-destructive">{rootDir.message}</p>
					) : rows.length === 0 ? (
						<p className="px-4 py-6 text-center text-sm text-muted-foreground">{t("files.emptyDir")}</p>
					) : (
						<VList className="flex-1 py-1 text-sm" role="tree" aria-label={t("files.tree")}>
							{rows.map((row) => (
								<div key={row.entry.path} role="none">
									{renamePath === row.entry.path ? (
										actions.input(row.depth)
									) : (
										<TreeRow
											row={row}
											selected={selected === row.entry.path}
											cut={actions.cutPath === row.entry.path}
											onActivate={() => activate(row)}
											onKeyDown={(event) => {
												focusPath.current = row.entry.path;
												setSelected(row.entry.path);
												actions.keyDown(event, row);
											}}
										/>
									)}
									{createIn === row.entry.path && actions.input(row.depth + 1)}
								</div>
							))}
						</VList>
					)}
					{rootDir?.status === "ready" && rootDir.truncated && (
						<p className="shrink-0 border-t px-3 py-1 text-xs text-muted-foreground">{t("files.dirTruncated")}</p>
					)}
				</div>
			</ContextMenuTrigger>
			{actions.menu(menuTarget, () => {
				if (menuTarget) activate(menuTarget);
			})}
			{actions.dialog}
		</ContextMenu>
	);
}

function TreeRow({
	row,
	onActivate,
	onKeyDown,
	selected,
	cut,
}: {
	row: Row;
	onActivate: () => void;
	onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
	selected: boolean;
	cut: boolean;
}) {
	const { t } = useTranslation();
	const { entry, depth, expanded, dir } = row;
	const DirIcon = expanded ? FolderOpen : Folder;
	return (
		<>
			<button
				type="button"
				role="treeitem"
				aria-expanded={entry.isDir ? expanded : undefined}
				aria-selected={selected}
				aria-haspopup="menu"
				data-file-path={entry.path}
				title={row.ref}
				draggable
				onDragStart={(e) =>
					setDraggedPath(e.dataTransfer, { path: entry.path, ref: row.ref, name: entry.name, isDir: entry.isDir })
				}
				onClick={onActivate}
				onKeyDown={onKeyDown}
				className={cn(
					"flex h-6 w-full items-center gap-1 pr-2 text-left hover:bg-muted focus-visible:bg-muted focus-visible:outline-none",
					selected && "bg-muted",
					cut && "opacity-50",
				)}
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
				{expanded && dir?.status === "loading" && !dir.entries && (
					<span className="ml-auto shrink-0 text-xs text-muted-foreground">{t("common.loading")}</span>
				)}
			</button>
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
