import type { DirEntry } from "@argon/shared";
import { ChevronUp, Ellipsis, Folder, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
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
import { displayPath } from "@/lib/format";
import { getClient, useApp } from "@/stores/app";
import { useDesktop } from "@/stores/desktop";

/**
 * Add a project: pick a folder on the backend machine, then start a session in it. Browsing goes
 * through the backend (fs.listDir), so this works the same for a local or a remote backend.
 */
export function AddProjectDialog() {
	const { t } = useTranslation();
	const open = useApp((s) => s.addProjectOpen);
	const onOpenChange = useApp((s) => s.setAddProjectOpen);
	const environment = useApp((s) => s.environment);
	const activeId = useDesktop((s) => s.activeId);
	const switching = useDesktop((s) => s.switching);
	const sessions = useApp((s) => s.sessions);
	const addProject = useApp((s) => s.addProject);
	const [path, setPath] = useState("");
	const [pathInput, setPathInput] = useState("");
	const [entries, setEntries] = useState<DirEntry[]>([]);
	const [parent, setParent] = useState<string | undefined>();
	const [error, setError] = useState<string>();
	const [loading, setLoading] = useState(false);
	const [creating, setCreating] = useState(false);
	const [picking, setPicking] = useState(false);
	const pickingRef = useRef(false);
	const browseRevision = useRef(0);
	const dialogRevision = useRef(0);
	const nativePicker = typeof window !== "undefined" ? window.argonDesktop?.pickLocalDirectory : undefined;
	const canPickLocal = !!nativePicker && activeId === "local" && !switching && !!environment;

	// Start next to the most recent project: new projects usually sit beside existing ones.
	const latestCwd = sessions[0]?.cwd;

	/** `up`: show the folder containing `target` (projects usually sit next to each other). */
	const browse = async (target?: string, up = false) => {
		const revision = ++browseRevision.current;
		const dialog = dialogRevision.current;
		setLoading(true);
		setError(undefined);
		try {
			let result = await getClient().request("fs.listDir", { path: target, dirsOnly: true });
			if (up && result.parent)
				result = await getClient().request("fs.listDir", { path: result.parent, dirsOnly: true });
			if (revision === browseRevision.current && dialog === dialogRevision.current) {
				setPath(result.path);
				setPathInput(result.path);
				setEntries(result.entries);
				setParent(result.parent);
			}
		} catch (e) {
			if (revision === browseRevision.current && dialog === dialogRevision.current)
				setError(e instanceof Error ? e.message : String(e));
		} finally {
			if (revision === browseRevision.current && dialog === dialogRevision.current) setLoading(false);
		}
	};

	const pickLocal = async () => {
		if (!canPickLocal || !nativePicker || pickingRef.current) return;
		pickingRef.current = true;
		setPicking(true);
		const revision = dialogRevision.current;
		const envId = environment?.id;
		try {
			const selected = await nativePicker();
			if (
				selected &&
				revision === dialogRevision.current &&
				useApp.getState().addProjectOpen &&
				useApp.getState().environment?.id === envId &&
				useDesktop.getState().activeId === "local" &&
				!useDesktop.getState().switching
			)
				await browse(selected);
		} catch (e) {
			if (revision === dialogRevision.current && useApp.getState().addProjectOpen)
				setError(e instanceof Error ? e.message : String(e));
		} finally {
			pickingRef.current = false;
			setPicking(false);
		}
	};

	// Invalidate pending native selections and backend listings on close or environment change.
	// biome-ignore lint/correctness/useExhaustiveDependencies: only reset on dialog / environment changes
	useEffect(() => {
		if (open) void browse(latestCwd, latestCwd !== undefined);
		return () => {
			dialogRevision.current++;
			browseRevision.current++;
		};
	}, [open, environment?.id, activeId]);

	const create = async (cwd: string) => {
		setCreating(true);
		try {
			await addProject(cwd);
			onOpenChange(false);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setCreating(false);
		}
	};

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

				<form
					className="flex gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						if (!picking) void browse(pathInput);
					}}
				>
					<Input
						value={pathInput}
						disabled={picking}
						onChange={(e) => setPathInput(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && e.nativeEvent.isComposing) e.preventDefault();
						}}
						className="font-mono text-xs"
					/>
					<Button
						type="button"
						variant="outline"
						size="icon"
						disabled={!parent || picking}
						aria-label={t("addProject.up")}
						title={t("addProject.up")}
						onClick={() => void browse(parent)}
					>
						<ChevronUp />
					</Button>
					{canPickLocal && (
						<Button
							type="button"
							variant="outline"
							size="icon"
							disabled={picking || creating}
							aria-label={t("addProject.browseLocal")}
							title={t("addProject.browseLocal")}
							onClick={() => void pickLocal()}
						>
							{picking ? <Loader2 className="animate-spin" /> : <Ellipsis />}
						</Button>
					)}
				</form>

				<div className="h-64 overflow-y-auto rounded-lg border">
					{loading ? (
						<div className="flex h-full items-center justify-center text-muted-foreground">
							<Loader2 className="size-4 animate-spin" />
						</div>
					) : error ? (
						<p className="p-3 text-sm text-destructive">{error}</p>
					) : entries.length === 0 ? (
						<p className="p-3 text-sm text-muted-foreground">{t("addProject.empty")}</p>
					) : (
						<ul className="p-1">
							{entries.map((entry) => (
								<li key={entry.path}>
									<button
										type="button"
										className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted"
										disabled={picking}
										onClick={() => void browse(entry.path)}
									>
										<Folder className="size-4 shrink-0 text-muted-foreground" />
										<span className="truncate">{entry.name}</span>
									</button>
								</li>
							))}
						</ul>
					)}
				</div>

				<DialogFooter className="items-center sm:justify-between">
					<span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={path}>
						{displayPath(path, environment?.homeDir)}
					</span>
					<Button
						className="shrink-0"
						onClick={() => void create(path)}
						disabled={!path || creating || picking || loading}
					>
						{creating && <Loader2 className="animate-spin" />}
						{t("common.addProject")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
