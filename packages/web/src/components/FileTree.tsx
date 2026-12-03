import type { DirEntry } from "@argon/shared";
import { ChevronRight, Folder, FolderOpen, ListCollapse, RotateCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { VList } from "virtua";
import { FileIcon } from "@/components/FileIcon";
import { Button } from "@/components/ui/button";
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
	const expanded = useSidePanel((s) => cwdPanel(s, cwd).expanded);
	const setExpanded = useSidePanel((s) => s.setExpanded);
	const collapseAll = useSidePanel((s) => s.collapseAll);
	const openFile = useSidePanel((s) => s.openFile);
	const [dirs, setDirs] = useState<Record<string, Dir>>({});
	const [root, setRoot] = useState<string>();
	const connected = useApp((s) => s.connection?.status === "connected");

	const fetchDir = useCallback(
		async (path: string) => {
			setDirs((current) => ({
				...current,
				[path]: { status: "loading", entries: current[path]?.status === "ready" ? current[path].entries : undefined },
			}));
			try {
				const result = await getClient().request("fs.listDir", { path, dirsOnly: false, tree });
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
		[tree],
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
				out.push({ entry, depth, ref, expanded: isOpen, dir: entry.isDir ? dirs[entry.path] : undefined });
				if (isOpen) walk(entry.path, depth + 1, `${ref}/`);
			}
		};
		if (root) walk(root, 0, "");
		return out;
	}, [dirs, expanded, root]);

	const rootDir = root ? dirs[root] : undefined;

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex h-8 shrink-0 items-center gap-1 border-b pr-1.5 pl-3">
				<span className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground" title={cwd}>
					{basename(cwd)}
				</span>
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
									openFile(cwd, { target: row.entry.path, cwd });
								}
							}}
						/>
					))}
				</VList>
			)}
			{rootDir?.status === "ready" && rootDir.truncated && (
				<p className="shrink-0 border-t px-3 py-1 text-xs text-muted-foreground">{t("files.dirTruncated")}</p>
			)}
		</div>
	);
}

function TreeRow({ row, onActivate }: { row: Row; onActivate: () => void }) {
	const { t } = useTranslation();
	const { entry, depth, expanded, dir } = row;
	const DirIcon = expanded ? FolderOpen : Folder;
	return (
		<>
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
				className="flex h-6 w-full items-center gap-1 pr-2 text-left hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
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
				<span className="min-w-0 truncate">{entry.name}</span>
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
