import type { DirEntry } from "@argon/shared";
import { ChevronUp, Eye, EyeOff, Folder, Home, Loader2 } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { filterAndRankDirs, splitFolderInput, withTrailingSeparator } from "@/lib/folder-picker";
import { displayPath } from "@/lib/format";
import { cn } from "@/lib/utils";
import { getClient, useApp } from "@/stores/app";

function highlightName(name: string, indices: readonly number[]): ReactNode {
	if (indices.length === 0) return name;
	const hit = new Set(indices);
	const parts: ReactNode[] = [];
	let i = 0;
	while (i < name.length) {
		const matched = hit.has(i);
		let j = i + 1;
		while (j < name.length && hit.has(j) === matched) j++;
		const chunk = name.slice(i, j);
		parts.push(
			matched ? (
				<span key={i} className="font-semibold text-foreground underline decoration-primary/60 underline-offset-2">
					{chunk}
				</span>
			) : (
				chunk
			),
		);
		i = j;
	}
	return parts;
}

/**
 * Add a project: VS Code Quick-Open style folder picker over `fs.listDir`, so it works the same for
 * a plain browser or a remote backend (SSH / WSL). Typing filters subfolders in real time or navigates
 * across `/` segments; Tab / Enter drills into a folder, and ⌘/Ctrl+Enter confirms the folder.
 */
export function AddProjectDialog() {
	const { t } = useTranslation();
	const open = useApp((s) => s.addProjectOpen);
	const onOpenChange = useApp((s) => s.setAddProjectOpen);
	const environment = useApp((s) => s.environment);
	const sessions = useApp((s) => s.sessions);
	const projects = useApp((s) => s.projects);
	const addProject = useApp((s) => s.addProject);

	const [path, setPath] = useState("");
	const [input, setInput] = useState("");
	const [entries, setEntries] = useState<DirEntry[]>([]);
	const [parent, setParent] = useState<string | undefined>();
	const [showHidden, setShowHidden] = useState(false);
	const [error, setError] = useState<string>();
	const [loading, setLoading] = useState(false);
	const [creating, setCreating] = useState(false);
	const [activeIndex, setActiveIndex] = useState(0);

	const inputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const requestSeq = useRef(0);
	const [loadedKey, setLoadedKey] = useState("");

	// Start next to the most recent project: new projects usually sit beside existing ones.
	const latestCwd = sessions[0]?.cwd ?? projects[0]?.cwd;

	const parsed = useMemo(() => splitFolderInput(input, path || undefined), [input, path]);
	const autoHidden = parsed.filter.startsWith(".");
	const effectiveHidden = showHidden || autoHidden;
	const desiredDir = parsed.dir ?? path;
	const desiredKey = `${effectiveHidden ? 1 : 0}:${desiredDir}`;
	const directoryReady = !loading && desiredKey === loadedKey;

	const loadDir = async (
		target: string | undefined,
		options?: { up?: boolean; syncInput?: boolean; hidden?: boolean },
	) => {
		const seq = ++requestSeq.current;
		const includeHidden = options?.hidden ?? effectiveHidden;
		setLoading(true);
		setError(undefined);
		try {
			let result = await getClient().request("fs.listDir", {
				path: target,
				dirsOnly: true,
				includeHidden,
			});
			if (options?.up && result.parent) {
				result = await getClient().request("fs.listDir", {
					path: result.parent,
					dirsOnly: true,
					includeHidden,
				});
			}
			if (seq !== requestSeq.current) return;
			const loadedDir = options?.syncInput ? splitFolderInput(withTrailingSeparator(result.path)).dir : target;
			setLoadedKey(`${includeHidden ? 1 : 0}:${loadedDir ?? result.path}`);
			setPath(result.path);
			setEntries(result.entries);
			setParent(result.parent);
			if (options?.syncInput) setInput(withTrailingSeparator(result.path));
		} catch (e) {
			if (seq !== requestSeq.current) return;
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			if (seq === requestSeq.current) setLoading(false);
		}
	};

	// biome-ignore lint/correctness/useExhaustiveDependencies: reset and load when the dialog opens
	useEffect(() => {
		if (!open) return;
		setLoadedKey("");
		setPath("");
		setInput("");
		setEntries([]);
		setParent(undefined);
		setActiveIndex(0);
		void loadDir(latestCwd, { up: latestCwd !== undefined, syncInput: true, hidden: showHidden });
	}, [open]);

	// Reload when the directory part of the input or hidden-files toggle changes while typing.
	// biome-ignore lint/correctness/useExhaustiveDependencies: debounced directory fetch driven by input
	useEffect(() => {
		if (!open || !desiredDir || desiredKey === loadedKey) return;

		const timer = setTimeout(() => {
			void loadDir(desiredDir, { hidden: effectiveHidden });
		}, 120);
		return () => clearTimeout(timer);
	}, [open, desiredDir, desiredKey, effectiveHidden]);

	const filtered = useMemo(() => filterAndRankDirs(entries, parsed.filter), [entries, parsed.filter]);

	// Reset highlight when filter or directory changes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset selection on filter/path change
	useEffect(() => {
		setActiveIndex(parsed.filter.trim() ? 0 : -1);
	}, [parsed.filter, path]);

	useEffect(() => {
		if (activeIndex < 0) return;
		listRef.current?.querySelector(`[data-index="${activeIndex}"]`)?.scrollIntoView({ block: "nearest" });
	}, [activeIndex]);

	const enterFolder = (folderPath: string) => {
		setActiveIndex(-1);
		void loadDir(folderPath, { syncInput: true });
		inputRef.current?.focus();
	};

	const create = async (cwd: string) => {
		if (!cwd || creating) return;
		setCreating(true);
		setError(undefined);
		try {
			await addProject(cwd);
			onOpenChange(false);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setCreating(false);
		}
	};

	const highlighted = directoryReady && activeIndex >= 0 ? filtered[activeIndex]?.entry : undefined;
	const targetPath = directoryReady ? (highlighted?.path ?? (parsed.filter ? "" : path)) : "";

	const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
		if (e.nativeEvent.isComposing) return;
		if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
			e.preventDefault();
			void create(targetPath);
			return;
		}
		if (!directoryReady) return;
		if (e.key === "ArrowDown") {
			if (filtered.length === 0) return;
			e.preventDefault();
			setActiveIndex((i) => (i + 1 >= filtered.length ? 0 : i + 1));
			return;
		}
		if (e.key === "ArrowUp") {
			if (filtered.length === 0) return;
			e.preventDefault();
			setActiveIndex((i) => (i <= 0 ? filtered.length - 1 : i - 1));
			return;
		}
		if (e.key === "Tab" && filtered.length > 0) {
			const pick = filtered[Math.max(activeIndex, 0)]?.entry;
			if (pick) {
				e.preventDefault();
				enterFolder(pick.path);
			}
			return;
		}
		if (e.key === "Enter") {
			e.preventDefault();
			if (highlighted) {
				enterFolder(highlighted.path);
				return;
			}
			const trimmed = input.trim();
			if (!trimmed) return;
			// Typed an explicit path without highlighting a child: navigate to it if different, else open it as project.
			const normalizedInput = trimmed.replace(/[/\\]+$/, "") || "/";
			const normalizedPath = path.replace(/[/\\]+$/, "") || "/";
			if (normalizedInput !== normalizedPath && !parsed.filter) {
				void loadDir(trimmed, { syncInput: true });
			} else if (!parsed.filter && path) {
				void create(path);
			} else if (filtered.length === 1 && filtered[0]) {
				enterFolder(filtered[0].entry.path);
			} else {
				void loadDir(trimmed, { syncInput: true });
			}
		}
	};

	const toggleHiddenLabel = showHidden ? t("addProject.hideDotfiles") : t("addProject.showDotfiles");

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="grid-cols-[minmax(0,1fr)] sm:max-w-lg">
				<DialogHeader>
					<DialogTitle>{t("common.addProject")}</DialogTitle>
					<DialogDescription>
						{environment
							? t("addProject.descriptionOn", { environment: environment.name })
							: t("addProject.description")}
					</DialogDescription>
				</DialogHeader>

				<div className="flex gap-1.5">
					<Input
						ref={inputRef}
						value={input}
						placeholder={t("addProject.inputPlaceholder")}
						aria-label={t("addProject.inputPlaceholder")}
						onChange={(e) => {
							setInput(e.target.value);
							setError(undefined);
						}}
						onKeyDown={onKeyDown}
						autoFocus
						spellCheck={false}
						autoComplete="off"
						className="font-mono text-xs"
					/>
					{environment?.homeDir && (
						<Tooltip>
							<TooltipTrigger asChild>
								<Button
									type="button"
									variant="outline"
									size="icon"
									aria-label={t("addProject.home")}
									onClick={() => enterFolder(environment.homeDir)}
								>
									<Home />
								</Button>
							</TooltipTrigger>
							<TooltipContent>{t("addProject.home")}</TooltipContent>
						</Tooltip>
					)}
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								type="button"
								variant="outline"
								size="icon"
								aria-label={t("addProject.parentFolder")}
								disabled={!parent}
								onClick={() => parent && enterFolder(parent)}
							>
								<ChevronUp />
							</Button>
						</TooltipTrigger>
						<TooltipContent>{t("addProject.parentFolder")}</TooltipContent>
					</Tooltip>
					<Tooltip>
						<TooltipTrigger asChild>
							<Button
								type="button"
								variant={showHidden ? "secondary" : "outline"}
								size="icon"
								aria-label={toggleHiddenLabel}
								aria-pressed={showHidden}
								onClick={() => setShowHidden((v) => !v)}
							>
								{showHidden ? <Eye /> : <EyeOff />}
							</Button>
						</TooltipTrigger>
						<TooltipContent>{toggleHiddenLabel}</TooltipContent>
					</Tooltip>
				</div>

				<div className="h-64 overflow-y-auto rounded-lg border">
					{error ? (
						<p className="p-3 text-sm text-destructive">{error}</p>
					) : !directoryReady ? (
						<div className="flex h-full items-center justify-center text-muted-foreground">
							<Loader2 className="size-4 animate-spin" />
						</div>
					) : entries.length === 0 ? (
						<p className="p-3 text-sm text-muted-foreground">{t("addProject.empty")}</p>
					) : filtered.length === 0 ? (
						<p className="p-3 text-sm text-muted-foreground">
							{t("addProject.noMatch", { query: parsed.filter.trim() })}
						</p>
					) : (
						<div ref={listRef} className="p-1" role="listbox" aria-label={t("common.addProject")}>
							{filtered.map(({ entry, indices }, index) => (
								<button
									key={entry.path}
									type="button"
									role="option"
									aria-selected={index === activeIndex}
									data-index={index}
									className={cn(
										"flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted/70",
										index === activeIndex && "bg-accent text-accent-foreground hover:bg-accent",
									)}
									onMouseEnter={() => setActiveIndex(index)}
									onClick={() => enterFolder(entry.path)}
									onDoubleClick={() => void create(entry.path)}
								>
									<Folder className="size-4 shrink-0 text-muted-foreground" />
									<span className="truncate">{highlightName(entry.name, indices)}</span>
								</button>
							))}
						</div>
					)}
				</div>

				<p className="text-[11px] text-muted-foreground">{t("addProject.hint")}</p>

				<DialogFooter className="items-center sm:justify-between">
					<span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={targetPath}>
						{displayPath(targetPath, environment?.homeDir)}
					</span>
					<Button className="shrink-0" onClick={() => void create(targetPath)} disabled={!targetPath || creating}>
						{creating && <Loader2 className="animate-spin" />}
						{t("common.addProject")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
