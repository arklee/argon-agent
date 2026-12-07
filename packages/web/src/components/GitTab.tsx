import {
	AgentClientError,
	type FileDiff,
	type GitChangeKind,
	type GitCommit,
	type GitFileStatus,
	type GitRepositoryRef,
	type GitStatus,
	type MethodResult,
} from "@argon/shared";
import {
	ArrowDown,
	ArrowLeft,
	ArrowUp,
	ChevronDown,
	ChevronRight,
	ChevronUp,
	Cloud,
	ExternalLink,
	GitBranch,
	RotateCw,
	Tag,
} from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { type DiffReview, DiffView, diffStats } from "@/components/DiffView";
import { FileIcon } from "@/components/FileIcon";
import { Button } from "@/components/ui/button";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { basename, relativeTime } from "@/lib/format";
import { commitFileInfo, type RefBadge, refBadges, remoteNames, splitPath } from "@/lib/git-display";
import { joinPath } from "@/lib/review-format";
import { unifiedToDisplay } from "@/lib/unified-diff";
import { cn } from "@/lib/utils";
import { getClient, useApp } from "@/stores/app";
import { useDesktop } from "@/stores/desktop";
import { cwdPanel, useSidePanel } from "@/stores/side-panel";

/** While the tab is shown, re-read status this often too: fs.watch misses edits made outside git and turns. */
const POLL_MS = 10_000;
const LOG_PAGE = 20;

type Load<T> = { status: "loading"; value?: T } | { status: "ready"; value: T } | { status: "error"; message: string };

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function copyToClipboard(text: string, successMessage: string, failMessage: string): void {
	navigator.clipboard.writeText(text).then(
		() => toast(successMessage),
		() => toast.error(failMessage),
	);
}

function commitMessage(commit: GitCommit): string {
	return commit.body ? `${commit.subject}\n\n${commit.body}` : commit.subject;
}

async function openWorkspaceFile(
	cwd: string,
	repoRoot: string,
	repoPath: string,
	verifyExists: boolean,
	openFile: ReturnType<typeof useSidePanel.getState>["openFile"],
	t: (key: string, options?: Record<string, unknown>) => string,
): Promise<void> {
	if (!verifyExists) {
		openFile(cwd, { target: repoPath, cwd: repoRoot });
		return;
	}
	try {
		await getClient().request("fs.readFile", { target: repoPath, cwd: repoRoot });
		openFile(cwd, { target: repoPath, cwd: repoRoot });
	} catch (error) {
		if (error instanceof AgentClientError && error.code === "not_found") {
			toast.error(t("git.fileNotInWorkspace"));
		} else {
			toast.error(t("files.error", { error: errorText(error) }));
		}
	}
}

function useDesktopActions() {
	const isLocalDesktop = useDesktop((s) => s.available && (!s.connections.length || s.activeId === "local"));
	const openLocalPath = useDesktop((s) => s.openLocalPath);
	const revealLocalPath = useDesktop((s) => s.revealLocalPath);
	return { isLocalDesktop, openLocalPath, revealLocalPath };
}

function RepoHeaderMenu({
	repoRoot,
	status,
	onRefresh,
}: {
	repoRoot: string;
	status?: GitStatus;
	onRefresh: () => void;
}) {
	const { t } = useTranslation();
	const { isLocalDesktop, revealLocalPath } = useDesktopActions();
	const branchOrHead = status?.branch ?? status?.head;
	return (
		<ContextMenuContent>
			{branchOrHead && (
				<ContextMenuItem onSelect={() => copyToClipboard(branchOrHead, t("git.copiedBranch"), t("chat.copyFailed"))}>
					{t("git.copyBranchName")}
				</ContextMenuItem>
			)}
			<ContextMenuItem onSelect={() => copyToClipboard(repoRoot, t("files.pathCopied"), t("chat.copyFailed"))}>
				{t("git.copyRepoPath")}
			</ContextMenuItem>
			<ContextMenuItem onSelect={onRefresh}>{t("files.refresh")}</ContextMenuItem>
			{isLocalDesktop && (
				<>
					<ContextMenuSeparator />
					<ContextMenuItem onSelect={() => void revealLocalPath(repoRoot)}>
						{t("files.revealInExplorer")}
					</ContextMenuItem>
				</>
			)}
		</ContextMenuContent>
	);
}

function CommitCopyItems({ commit }: { commit: GitCommit }) {
	const { t } = useTranslation();
	return (
		<>
			<ContextMenuItem onSelect={() => copyToClipboard(commit.hash, t("git.copiedHash"), t("chat.copyFailed"))}>
				{t("git.copyCommitHash")}
			</ContextMenuItem>
			<ContextMenuItem onSelect={() => copyToClipboard(commit.shortHash, t("git.copiedHash"), t("chat.copyFailed"))}>
				{t("git.copyShortHash")}
			</ContextMenuItem>
			<ContextMenuItem
				onSelect={() => copyToClipboard(commitMessage(commit), t("git.copiedMessage"), t("chat.copyFailed"))}
			>
				{t("git.copyCommitMessage")}
			</ContextMenuItem>
		</>
	);
}

/** Re-runs `refresh` when the backend reports a change in `repoRoot`, and every POLL_MS while the page is visible. */
function useGitRefresh(repoRoot: string | undefined, refresh: () => void) {
	const connected = useApp((s) => s.connection?.status === "connected");
	useEffect(() => {
		if (!connected || !repoRoot) return;
		const unsubscribe = getClient().onGlobalEvent((event) => {
			if (event.type === "git_changed" && event.repoRoot === repoRoot) refresh();
		});
		const timer = setInterval(() => {
			if (document.visibilityState === "visible") refresh();
		}, POLL_MS);
		return () => {
			unsubscribe();
			clearInterval(timer);
		};
	}, [connected, repoRoot, refresh]);
}

// ---------------------------------------------------------------------------
// What the detail view shows: one file of the working tree or of a commit
// ---------------------------------------------------------------------------

type ChangeKind = GitChangeKind | "untracked";

type DiffTarget =
	| {
			source: "work";
			key: string;
			repoRoot: string;
			file: GitFileStatus;
			staged: boolean;
			kind: ChangeKind | undefined;
			group: Group["id"];
	  }
	| {
			source: "commit";
			key: string;
			repoRoot: string;
			commit: GitCommit;
			diff: FileDiff;
			kind: ChangeKind;
			origPath?: string;
	  };

interface Selection {
	items: DiffTarget[];
	index: number;
}

type Select = (items: DiffTarget[], index: number) => void;

/**
 * The Git tab of the side panel (decisions D26, docs/git.md P1): read-only status, diffs and recent
 * commits of the repositories at and below the session cwd. Like VS Code, the list stays compact and a
 * file's diff opens in its own full-height view; the list stays mounted (expansion, scroll) meanwhile.
 */
export function GitTab({ cwd }: { cwd: string }) {
	const { t } = useTranslation();
	const fileHistory = useSidePanel((s) => cwdPanel(s, cwd).fileHistory);
	const clearFileHistory = useSidePanel((s) => s.clearFileHistory);
	const [repos, setRepos] = useState<Load<{ repositories: GitRepositoryRef[]; truncated?: boolean }>>({
		status: "loading",
	});
	const [selection, setSelection] = useState<Selection>();
	const [lastKey, setLastKey] = useState<string>();
	// Once the user asks to scan subdirectories, rescans and refreshes keep doing so for this cwd.
	const [subdirsFor, setSubdirsFor] = useState<string>();
	const scanSubdirs = subdirsFor === cwd;

	const scan = useCallback(async () => {
		setRepos((current) => (current.status === "ready" ? { status: "loading", value: current.value } : current));
		try {
			setRepos({ status: "ready", value: await getClient().request("git.repositories", { cwd, scanSubdirs }) });
		} catch (error) {
			setRepos({ status: "error", message: errorText(error) });
		}
	}, [cwd, scanSubdirs]);

	useEffect(() => {
		setRepos({ status: "loading" });
		setSelection(undefined);
		void scan();
	}, [scan]);

	const select = useCallback<Select>((items, index) => {
		setSelection({ items, index });
		setLastKey(items[index]?.key);
	}, []);

	const list = repos.status === "error" ? undefined : repos.value;
	const single = list?.repositories.length === 1;
	const rescan = (
		<Button
			variant="ghost"
			size="icon-xs"
			aria-label={t("git.rescan")}
			title={t("git.rescan")}
			onClick={() => void scan()}
		>
			<RotateCw />
		</Button>
	);
	const current = selection?.items[selection.index];

	if (fileHistory) {
		return (
			<FileHistoryView
				key={fileHistory.nonce}
				cwd={cwd}
				filePath={fileHistory.path}
				initialRepoRoot={fileHistory.repoRoot}
				initialRepoPath={fileHistory.repoPath}
				onBack={() => clearFileHistory(cwd)}
			/>
		);
	}

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			{current && selection && (
				<DiffDetail
					cwd={cwd}
					target={current}
					index={selection.index}
					total={selection.items.length}
					onMove={(index) => select(selection.items, index)}
					onBack={() => setSelection(undefined)}
				/>
			)}
			<div className={cn("flex min-h-0 flex-1 flex-col", current && "hidden")}>
				{!single && (
					<div className="flex h-8 shrink-0 items-center gap-1 border-b pr-1.5 pl-3">
						<span className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
							{list ? t("git.repositories", { count: list.repositories.length }) : t("git.title")}
						</span>
						{rescan}
					</div>
				)}
				<div className="min-h-0 flex-1 overflow-auto">
					{repos.status === "error" ? (
						<Note tone="error">{repos.message}</Note>
					) : !list ? (
						<Note>{t("common.loading")}</Note>
					) : list.repositories.length === 0 ? (
						<div className="flex flex-col items-center gap-3 px-4 py-8 text-center">
							<p className="text-sm text-muted-foreground">{t("git.noRepository")}</p>
							<Button variant="outline" size="sm" onClick={() => setSubdirsFor(cwd)}>
								{t("git.scanSubdirs")}
							</Button>
						</div>
					) : single ? (
						<RepositorySection
							key={list.repositories[0]!.root}
							cwd={cwd}
							repo={list.repositories[0]!}
							single
							actions={rescan}
							lastKey={lastKey}
							onSelect={select}
						/>
					) : (
						<>
							<MultiRepoView cwd={cwd} repositories={list.repositories} lastKey={lastKey} onSelect={select} />
							{list.truncated && <Note>{t("git.moreRepositories")}</Note>}
						</>
					)}
				</div>
			</div>
		</div>
	);
}

interface RepoRuntime {
	status: Load<GitStatus>;
	logVersion: number;
}

function RepoStatusWatcher({
	repoRoot,
	refreshKey,
	onUpdate,
}: {
	repoRoot: string;
	refreshKey: number;
	onUpdate: (repoRoot: string, next: RepoRuntime) => void;
}) {
	const [status, setStatus] = useState<Load<GitStatus>>({ status: "loading" });
	const [logVersion, setLogVersion] = useState(0);

	const refresh = useCallback(async () => {
		try {
			setStatus({ status: "ready", value: await getClient().request("git.status", { repoRoot }) });
		} catch (error) {
			setStatus({ status: "error", message: errorText(error) });
		}
		setLogVersion((v) => v + 1);
	}, [repoRoot]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey triggers manual refresh
	useEffect(() => {
		void refresh();
	}, [refresh, refreshKey]);
	useGitRefresh(repoRoot, refresh);

	useEffect(() => {
		onUpdate(repoRoot, { status, logVersion });
	}, [repoRoot, status, logVersion, onUpdate]);

	return null;
}

function MultiRepoView({
	cwd,
	repositories,
	lastKey,
	onSelect,
}: {
	cwd: string;
	repositories: GitRepositoryRef[];
	lastKey?: string;
	onSelect: Select;
}) {
	const { t } = useTranslation();
	const gitCollapsed = useSidePanel((s) => cwdPanel(s, cwd).gitCollapsed);
	const setGitCollapsed = useSidePanel((s) => s.setGitCollapsed);
	const [changesOpen, setChangesOpen] = useState(true);
	const [historyOpen, setHistoryOpen] = useState(true);
	const [historyRepos, setHistoryRepos] = useState<Record<string, boolean>>({});
	const [repoStates, setRepoStates] = useState<Record<string, RepoRuntime>>({});
	const [refreshKeys, setRefreshKeys] = useState<Record<string, number>>({});

	const handleUpdate = useCallback((repoRoot: string, next: RepoRuntime) => {
		setRepoStates((prev) => ({ ...prev, [repoRoot]: next }));
	}, []);

	const refreshRepo = useCallback((repoRoot: string) => {
		setRefreshKeys((prev) => ({ ...prev, [repoRoot]: (prev[repoRoot] ?? 0) + 1 }));
	}, []);

	const totalChanges = useMemo(
		() =>
			repositories.reduce((sum, repo) => {
				const st = repoStates[repo.root]?.status;
				return sum + (st?.status === "ready" ? st.value.files.length : 0);
			}, 0),
		[repositories, repoStates],
	);

	return (
		<div className="pb-2">
			{repositories.map((repo) => (
				<RepoStatusWatcher
					key={repo.root}
					repoRoot={repo.root}
					refreshKey={refreshKeys[repo.root] ?? 0}
					onUpdate={handleUpdate}
				/>
			))}
			<div>
				<SectionHeader
					title={t("git.changes")}
					count={totalChanges}
					open={changesOpen}
					onToggle={() => setChangesOpen(!changesOpen)}
				/>
				{changesOpen &&
					repositories.map((repo) => {
						const state = repoStates[repo.root]?.status ?? { status: "loading" as const };
						const value = state.status === "error" ? undefined : state.value;
						const name = repo.label || basename(repo.root);
						const open = !gitCollapsed.includes(repo.root);
						return (
							<div key={repo.root} className="border-b border-border/50 last:border-b-0">
								<ContextMenu>
									<ContextMenuTrigger asChild>
										<button
											type="button"
											aria-expanded={open}
											onClick={() => setGitCollapsed(cwd, repo.root, open)}
											className="flex h-7 w-full items-center gap-1.5 pr-3 pl-4 text-left text-sm hover:bg-muted data-[state=open]:bg-muted"
											title={repo.root}
										>
											<ChevronRight
												className={cn(
													"size-3.5 shrink-0 text-muted-foreground transition-transform",
													open && "rotate-90",
												)}
											/>
											<span className="min-w-0 shrink-0 truncate font-medium">{name}</span>
											{value && <BranchSummary status={value} compact />}
											{value && value.files.length > 0 && (
												<span className="ml-auto shrink-0 rounded-full bg-muted px-1.5 text-xs text-muted-foreground tabular-nums">
													{value.files.length}
												</span>
											)}
										</button>
									</ContextMenuTrigger>
									<RepoHeaderMenu repoRoot={repo.root} status={value} onRefresh={() => refreshRepo(repo.root)} />
								</ContextMenu>
								{open &&
									(state.status === "error" ? (
										<Note tone="error">{state.message}</Note>
									) : !value ? (
										<Note>{t("common.loading")}</Note>
									) : (
										<Changes cwd={cwd} status={value} lastKey={lastKey} onSelect={onSelect} hideHeader />
									))}
							</div>
						);
					})}
			</div>
			<div className="mt-1 border-t pt-1">
				<SectionHeader
					title={t("git.recentCommits")}
					open={historyOpen}
					onToggle={() => setHistoryOpen(!historyOpen)}
				/>
				{historyOpen &&
					repositories.map((repo) => {
						const runtime = repoStates[repo.root];
						const state = runtime?.status;
						const value = state && state.status !== "error" ? state.value : undefined;
						const name = repo.label || basename(repo.root);
						const open = Boolean(historyRepos[repo.root]);
						return (
							<div key={repo.root}>
								<ContextMenu>
									<ContextMenuTrigger asChild>
										<button
											type="button"
											aria-expanded={open}
											onClick={() => setHistoryRepos((prev) => ({ ...prev, [repo.root]: !open }))}
											className="flex h-7 w-full items-center gap-1.5 pr-3 pl-4 text-left text-sm hover:bg-muted data-[state=open]:bg-muted"
											title={repo.root}
										>
											<ChevronRight
												className={cn(
													"size-3.5 shrink-0 text-muted-foreground transition-transform",
													open && "rotate-90",
												)}
											/>
											<span className="min-w-0 shrink-0 truncate font-medium">{name}</span>
											{value && <BranchSummary status={value} compact />}
										</button>
									</ContextMenuTrigger>
									<RepoHeaderMenu repoRoot={repo.root} status={value} onRefresh={() => refreshRepo(repo.root)} />
								</ContextMenu>
								{open && (
									<RecentCommits
										cwd={cwd}
										repoRoot={repo.root}
										upstream={value?.upstream}
										version={runtime?.logVersion ?? 0}
										lastKey={lastKey}
										onSelect={onSelect}
										hideHeader
									/>
								)}
							</div>
						);
					})}
			</div>
		</div>
	);
}

function RepositorySection({
	cwd,
	repo,
	single,
	actions,
	lastKey,
	onSelect,
}: {
	cwd: string;
	repo: GitRepositoryRef;
	single: boolean;
	actions?: ReactNode;
	lastKey?: string;
	onSelect: Select;
}) {
	const { t } = useTranslation();
	const collapsed = useSidePanel((s) => cwdPanel(s, cwd).gitCollapsed.includes(repo.root));
	const setGitCollapsed = useSidePanel((s) => s.setGitCollapsed);
	const [status, setStatus] = useState<Load<GitStatus>>({ status: "loading" });
	const [logVersion, setLogVersion] = useState(0);
	const open = single || !collapsed;

	const refresh = useCallback(async () => {
		try {
			setStatus({ status: "ready", value: await getClient().request("git.status", { repoRoot: repo.root }) });
		} catch (error) {
			setStatus({ status: "error", message: errorText(error) });
		}
		setLogVersion((v) => v + 1);
	}, [repo.root]);

	useEffect(() => {
		if (open) void refresh();
	}, [open, refresh]);
	useGitRefresh(open ? repo.root : undefined, refresh);

	const value = status.status === "error" ? undefined : status.value;
	const name = repo.label || basename(repo.root);

	return (
		<section className={cn(!single && "border-b")}>
			{single ? (
				<ContextMenu>
					<ContextMenuTrigger asChild>
						<div className="flex h-8 items-center gap-2 border-b pr-1.5 pl-3 data-[state=open]:bg-muted">
							{value ? <BranchSummary status={value} /> : <span className="flex-1" />}
							{actions}
						</div>
					</ContextMenuTrigger>
					<RepoHeaderMenu repoRoot={repo.root} status={value} onRefresh={() => void refresh()} />
				</ContextMenu>
			) : (
				<ContextMenu>
					<ContextMenuTrigger asChild>
						<button
							type="button"
							aria-expanded={open}
							onClick={() => setGitCollapsed(cwd, repo.root, open)}
							className="flex h-8 w-full items-center gap-1.5 px-2 text-left text-sm hover:bg-muted data-[state=open]:bg-muted"
							title={repo.root}
						>
							<ChevronRight
								className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
							/>
							<span className="min-w-0 shrink-0 truncate font-medium">{name}</span>
							{value && <BranchSummary status={value} compact />}
							{value && value.files.length > 0 && (
								<span className="ml-auto shrink-0 rounded-full bg-muted px-1.5 text-xs text-muted-foreground tabular-nums">
									{value.files.length}
								</span>
							)}
						</button>
					</ContextMenuTrigger>
					<RepoHeaderMenu repoRoot={repo.root} status={value} onRefresh={() => void refresh()} />
				</ContextMenu>
			)}
			{open &&
				(status.status === "error" ? (
					<Note tone="error">{status.message}</Note>
				) : !value ? (
					<Note>{t("common.loading")}</Note>
				) : (
					<div className="pb-2">
						<Changes cwd={cwd} status={value} lastKey={lastKey} onSelect={onSelect} />
						<RecentCommits
							cwd={cwd}
							repoRoot={repo.root}
							upstream={value.upstream}
							version={logVersion}
							lastKey={lastKey}
							onSelect={onSelect}
						/>
					</div>
				))}
		</section>
	);
}

/** Branch, sync state against the upstream, and an in-progress operation, on one line. */
function BranchSummary({ status, compact }: { status: GitStatus; compact?: boolean }) {
	const { t } = useTranslation();
	const details = [
		status.operation && t(`git.operation.${status.operation}`),
		status.worktreeOf && t("git.worktreeOf", { path: basename(status.worktreeOf) }),
	].filter(Boolean);
	return (
		<span className="flex min-w-0 flex-1 items-center gap-2 text-xs text-muted-foreground">
			<span className={cn("flex min-w-0 items-center gap-1", !compact && "text-sm font-medium text-foreground")}>
				<GitBranch className="size-3.5 shrink-0" />
				<span className="truncate">{status.branch ?? t("git.detached", { head: status.head ?? "" })}</span>
			</span>
			{status.upstream && (
				<span className="flex shrink-0 items-center gap-1.5 tabular-nums" title={status.upstream}>
					{status.ahead || status.behind ? (
						<>
							{!!status.ahead && (
								<span className="flex items-center" title={t("git.ahead", { count: status.ahead })}>
									<ArrowUp className="size-3" />
									{status.ahead}
								</span>
							)}
							{!!status.behind && (
								<span className="flex items-center" title={t("git.behind", { count: status.behind })}>
									<ArrowDown className="size-3" />
									{status.behind}
								</span>
							)}
						</>
					) : (
						!compact && t("git.upToDate")
					)}
				</span>
			)}
			{details.map((detail) => (
				<span key={detail} className="shrink-0 rounded bg-amber-500/15 px-1.5 text-amber-700 dark:text-amber-300">
					{detail}
				</span>
			))}
		</span>
	);
}

/** A collapsible view heading inside a repository, VS Code style. */
function SectionHeader({
	title,
	count,
	open,
	onToggle,
}: {
	title: string;
	count?: number;
	open: boolean;
	onToggle: () => void;
}) {
	return (
		<button
			type="button"
			aria-expanded={open}
			onClick={onToggle}
			className="mt-1 flex h-6 w-full items-center gap-1 pr-3 pl-1.5 text-left text-xs font-medium text-muted-foreground hover:text-foreground"
		>
			<ChevronRight className={cn("size-3.5 shrink-0 transition-transform", open && "rotate-90")} />
			<span className="flex-1">{title}</span>
			{count !== undefined && <span className="tabular-nums">{count}</span>}
		</button>
	);
}

type Group = { id: "conflicted" | "staged" | "unstaged" | "untracked"; staged: boolean; files: GitFileStatus[] };

function groups(files: GitFileStatus[]): Group[] {
	const out: Group[] = [
		{ id: "conflicted", staged: false, files: files.filter((f) => f.conflicted) },
		{ id: "staged", staged: true, files: files.filter((f) => !f.conflicted && f.staged) },
		{ id: "unstaged", staged: false, files: files.filter((f) => !f.conflicted && f.unstaged) },
		{ id: "untracked", staged: false, files: files.filter((f) => f.untracked) },
	];
	return out.filter((g) => g.files.length > 0);
}

function Changes({
	cwd,
	status,
	lastKey,
	onSelect,
	hideHeader,
}: {
	cwd: string;
	status: GitStatus;
	lastKey?: string;
	onSelect: Select;
	hideHeader?: boolean;
}) {
	const { t } = useTranslation();
	const openFile = useSidePanel((s) => s.openFile);
	const openFileHistory = useSidePanel((s) => s.openFileHistory);
	const { isLocalDesktop, openLocalPath, revealLocalPath } = useDesktopActions();
	const [open, setOpen] = useState(true);
	const list = useMemo(() => groups(status.files), [status.files]);
	// One flat list, so the detail view can step through every change of the repository.
	const targets = useMemo(
		() =>
			list.flatMap((group) =>
				group.files.map(
					(file): DiffTarget => ({
						source: "work",
						key: `work:${status.root}:${group.id}:${file.path}`,
						repoRoot: status.root,
						file,
						staged: group.staged,
						group: group.id,
						kind: group.id === "untracked" ? "untracked" : group.staged ? file.staged : file.unstaged,
					}),
				),
			),
		[list, status.root],
	);
	const total = targets.length;
	const showBody = hideHeader || open;
	return (
		<div>
			{!hideHeader && (
				<SectionHeader title={t("git.changes")} count={total} open={open} onToggle={() => setOpen(!open)} />
			)}
			{showBody &&
				(total === 0 ? (
					<p className="py-1 pr-3 pl-7 text-xs text-muted-foreground">{t("git.clean")}</p>
				) : (
					<>
						{list.map((group) => (
							<div key={group.id}>
								{list.length > 1 && (
									<div className="flex h-6 items-center pr-3 pl-7 text-xs text-muted-foreground">
										<span className="flex-1">{t(`git.group.${group.id}`)}</span>
										<span className="tabular-nums">{group.files.length}</span>
									</div>
								)}
								{targets.map(
									(target, index) =>
										target.source === "work" &&
										target.group === group.id && (
											<FileRow
												key={target.key}
												path={target.file.path}
												origPath={target.file.origPath}
												kind={target.kind}
												conflicted={target.file.conflicted}
												active={target.key === lastKey}
												indent="pl-7"
												onSelect={() => onSelect(targets, index)}
												menu={
													<ContextMenuContent>
														<ContextMenuItem onSelect={() => onSelect(targets, index)}>
															{t("git.openDiff")}
														</ContextMenuItem>
														{target.kind !== "deleted" && (
															<ContextMenuItem
																onSelect={() =>
																	void openWorkspaceFile(cwd, target.repoRoot, target.file.path, false, openFile, t)
																}
															>
																{t("files.open")}
															</ContextMenuItem>
														)}
														{target.group !== "untracked" && (
															<ContextMenuItem
																onSelect={() =>
																	openFileHistory(cwd, joinPath(target.repoRoot, target.file.path), {
																		repoRoot: target.repoRoot,
																		repoPath: target.file.path,
																	})
																}
															>
																{t("files.viewGitHistory")}
															</ContextMenuItem>
														)}
														<ContextMenuSeparator />
														<ContextMenuItem
															onSelect={() =>
																copyToClipboard(target.file.path, t("files.pathCopied"), t("chat.copyFailed"))
															}
														>
															{t("files.copyRelativePath")}
														</ContextMenuItem>
														<ContextMenuItem
															onSelect={() =>
																copyToClipboard(
																	joinPath(target.repoRoot, target.file.path),
																	t("files.pathCopied"),
																	t("chat.copyFailed"),
																)
															}
														>
															{t("files.copyAbsolutePath")}
														</ContextMenuItem>
														{isLocalDesktop && target.kind !== "deleted" && (
															<>
																<ContextMenuSeparator />
																<ContextMenuItem
																	onSelect={() => void openLocalPath(joinPath(target.repoRoot, target.file.path))}
																>
																	{t("files.openInSystem")}
																</ContextMenuItem>
																<ContextMenuItem
																	onSelect={() => void revealLocalPath(joinPath(target.repoRoot, target.file.path))}
																>
																	{t("files.revealInExplorer")}
																</ContextMenuItem>
															</>
														)}
													</ContextMenuContent>
												}
											/>
										),
								)}
							</div>
						))}
						{status.truncated && <Note>{t("git.truncated")}</Note>}
					</>
				))}
		</div>
	);
}

const KIND_LETTER: Record<ChangeKind, string> = {
	added: "A",
	modified: "M",
	deleted: "D",
	renamed: "R",
	copied: "C",
	typechange: "T",
	untracked: "U",
};
const KIND_COLOR: Partial<Record<ChangeKind, string>> = {
	added: "text-emerald-600 dark:text-emerald-400",
	untracked: "text-emerald-600 dark:text-emerald-400",
	deleted: "text-red-600 dark:text-red-400",
	modified: "text-amber-600 dark:text-amber-400",
	renamed: "text-sky-600 dark:text-sky-400",
	copied: "text-sky-600 dark:text-sky-400",
};

function KindLetter({ kind, conflicted }: { kind: ChangeKind | undefined; conflicted?: boolean }) {
	const { t } = useTranslation();
	return (
		<span
			className={cn(
				"w-3.5 shrink-0 text-center font-mono text-xs font-semibold",
				conflicted ? "text-red-600 dark:text-red-400" : (kind && KIND_COLOR[kind]) || "text-muted-foreground",
			)}
			title={conflicted ? t("git.group.conflicted") : kind && t(`git.kind.${kind}`)}
		>
			{conflicted ? "!" : kind ? KIND_LETTER[kind] : "?"}
		</span>
	);
}

/** One changed file: the same row for working-tree changes and for files of a commit. */
function FileRow({
	path,
	origPath,
	kind,
	conflicted,
	stats,
	active,
	indent,
	onSelect,
	menu,
}: {
	path: string;
	origPath?: string;
	kind: ChangeKind | undefined;
	conflicted?: boolean;
	stats?: { added: number; removed: number };
	active?: boolean;
	indent: string;
	onSelect: () => void;
	menu?: ReactNode;
}) {
	const [name, dir] = splitPath(path);
	const row = (
		<button
			type="button"
			onClick={onSelect}
			title={origPath ? `${origPath} → ${path}` : path}
			className={cn(
				"flex h-6 w-full items-center gap-1.5 pr-3 text-left text-sm hover:bg-muted data-[state=open]:bg-muted",
				indent,
				active && "bg-muted/70",
			)}
		>
			<FileIcon name={name} className="size-3.5 shrink-0" />
			<span
				className={cn("min-w-0 shrink truncate", kind === "deleted" && "line-through decoration-muted-foreground/60")}
			>
				{name}
			</span>
			<span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{dir}</span>
			{stats && (stats.added > 0 || stats.removed > 0) && (
				<span className="shrink-0 font-mono text-xs tabular-nums">
					{stats.added > 0 && <span className="text-emerald-600 dark:text-emerald-400">+{stats.added}</span>}
					{stats.added > 0 && stats.removed > 0 && " "}
					{stats.removed > 0 && <span className="text-red-600 dark:text-red-400">−{stats.removed}</span>}
				</span>
			)}
			<KindLetter kind={kind} conflicted={conflicted} />
		</button>
	);
	if (!menu) return row;
	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
			{menu}
		</ContextMenu>
	);
}

// ---------------------------------------------------------------------------
// Commit graph
// ---------------------------------------------------------------------------

function RecentCommits({
	cwd,
	repoRoot,
	upstream,
	version,
	lastKey,
	onSelect,
	hideHeader,
}: {
	cwd: string;
	repoRoot: string;
	upstream?: string;
	version: number;
	lastKey?: string;
	onSelect: Select;
	hideHeader?: boolean;
}) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(true);
	const [history, setHistory] = useState<MethodResult<"git.log">>();
	const commits = history?.commits;
	const hasMore = history?.hasMore;
	const [error, setError] = useState<string>();
	const [loadingMore, setLoadingMore] = useState(false);
	const generation = useRef(0);
	const remotes = useMemo(() => remoteNames(commits?.map((c) => c.refs) ?? [], upstream), [commits, upstream]);

	// Each refresh reloads the first page (a new commit or a checkout changes it).
	// biome-ignore lint/correctness/useExhaustiveDependencies: `version` triggers the reload
	useEffect(() => {
		let live = true;
		const id = ++generation.current;
		getClient()
			.request("git.log", { repoRoot, limit: LOG_PAGE })
			.then(
				(result) => {
					if (!live || id !== generation.current) return;
					setHistory((current) => {
						if (
							current &&
							current.commits[0]?.hash === result.commits[0]?.hash &&
							current.commits.length > result.commits.length
						)
							return {
								commits: [...result.commits, ...current.commits.slice(result.commits.length)],
								hasMore: current.hasMore,
							};
						return result;
					});
					setError(undefined);
				},
				(e) => live && id === generation.current && setError(errorText(e)),
			);
		return () => {
			live = false;
		};
	}, [repoRoot, version]);

	const loadMore = async () => {
		const last = commits?.at(-1);
		if (!last) return;
		setLoadingMore(true);
		const id = ++generation.current;
		try {
			const result = await getClient().request("git.log", { repoRoot, limit: LOG_PAGE, before: last.hash });
			if (id !== generation.current) return;
			setHistory((current) => ({ commits: [...(current?.commits ?? []), ...result.commits], hasMore: result.hasMore }));
		} catch (e) {
			if (id === generation.current) setError(errorText(e));
		} finally {
			setLoadingMore(false);
		}
	};

	return (
		<div>
			{!hideHeader && <SectionHeader title={t("git.recentCommits")} open={open} onToggle={() => setOpen(!open)} />}
			{(hideHeader || open) &&
				(error && !commits ? (
					<Note tone="error">{error}</Note>
				) : !commits ? (
					<Note>{t("common.loading")}</Note>
				) : commits.length === 0 ? (
					<p className="py-1 pr-3 pl-7 text-xs text-muted-foreground">{t("git.noCommits")}</p>
				) : (
					<>
						<ol>
							{commits.map((commit, i) => (
								<CommitRow
									key={commit.hash}
									cwd={cwd}
									repoRoot={repoRoot}
									commit={commit}
									badges={refBadges(commit.refs, remotes)}
									first={i === 0}
									last={i === commits.length - 1 && !hasMore}
									lastKey={lastKey}
									onSelect={onSelect}
								/>
							))}
						</ol>
						{hasMore && (
							<div className="py-1 pl-7">
								<Button size="xs" variant="ghost" disabled={loadingMore} onClick={() => void loadMore()}>
									{t("git.loadMore")}
								</Button>
							</div>
						)}
					</>
				))}
		</div>
	);
}

/** Graph lane: x of the line inside the row (left padding 0.5rem + half the 0.875rem gutter). */
const LANE = "left-[0.9375rem]";

function CommitRow({
	cwd,
	repoRoot,
	commit,
	badges,
	first,
	last,
	lastKey,
	onSelect,
}: {
	cwd: string;
	repoRoot: string;
	commit: GitCommit;
	badges: RefBadge[];
	first: boolean;
	last: boolean;
	lastKey?: string;
	onSelect: Select;
}) {
	const { t } = useTranslation();
	const supported = useApp(
		(s) => s.connection?.status === "connected" && s.connection.capabilities.includes("git.commitDiff"),
	);
	const [expanded, setExpanded] = useState(false);
	const head = badges.some((b) => b.kind === "head" || (b.kind === "branch" && b.head));
	const shown = badges.slice(0, 2);
	const hidden = badges.slice(2);
	const date = new Date(commit.authoredAt).toLocaleString();
	return (
		<li className="relative">
			{/* The lane runs through expanded file rows and stops at the first and last dots (row centre: 0.875rem). */}
			{!(first && last) && (
				<span
					aria-hidden
					className={cn("absolute w-px bg-sky-500/50", LANE, first ? "top-3.5" : "top-0", last ? "h-3.5" : "bottom-0")}
				/>
			)}
			<ContextMenu>
				<ContextMenuTrigger asChild>
					<button
						type="button"
						aria-disabled={!supported}
						aria-expanded={supported ? expanded : undefined}
						onClick={() => supported && setExpanded(!expanded)}
						className={cn(
							"relative flex h-7 w-full items-center gap-2 pr-3 pl-7 text-left text-sm data-[state=open]:bg-muted",
							supported && "hover:bg-muted",
						)}
						title={`${commit.subject}\n\n${commit.shortHash} · ${commit.authorName} · ${date}`}
					>
						<span
							aria-hidden
							className={cn(
								"absolute top-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border-[1.5px] border-sky-500",
								LANE,
								head ? "bg-sky-500" : "bg-background",
							)}
						/>
						<span className={cn("min-w-0 flex-1 truncate", head && "font-medium")}>{commit.subject}</span>
						{shown.map((badge) => (
							<RefPill key={badgeKey(badge)} badge={badge} />
						))}
						{hidden.length > 0 && (
							<span
								className="shrink-0 rounded bg-muted px-1 text-xs text-muted-foreground"
								title={hidden.map(badgeKey).join("\n")}
							>
								+{hidden.length}
							</span>
						)}
						<span className="shrink-0 text-xs text-muted-foreground tabular-nums">
							{relativeTime(commit.authoredAt)}
						</span>
					</button>
				</ContextMenuTrigger>
				<ContextMenuContent>
					{supported && (
						<>
							<ContextMenuItem onSelect={() => setExpanded(!expanded)}>
								{expanded ? t("git.collapseCommit") : t("git.expandCommit")}
							</ContextMenuItem>
							<ContextMenuSeparator />
						</>
					)}
					<CommitCopyItems commit={commit} />
				</ContextMenuContent>
			</ContextMenu>
			{expanded && supported && (
				<CommitFiles cwd={cwd} repoRoot={repoRoot} commit={commit} lastKey={lastKey} onSelect={onSelect} />
			)}
			{expanded && !supported && <Note>{t("git.noDiff")}</Note>}
		</li>
	);
}

function badgeKey(badge: RefBadge): string {
	return badge.kind === "head" ? "HEAD" : `${badge.kind}:${badge.name}`;
}

function RefPill({ badge }: { badge: RefBadge }) {
	const { t } = useTranslation();
	if (badge.kind === "head")
		return <span className="shrink-0 rounded bg-muted px-1 font-mono text-xs text-muted-foreground">HEAD</span>;
	const Icon = badge.kind === "tag" ? Tag : badge.kind === "remote" ? Cloud : GitBranch;
	return (
		<span
			className={cn(
				"flex max-w-32 shrink-0 items-center gap-1 rounded px-1 text-xs",
				badge.kind === "branch" ? "bg-sky-500/15 text-sky-700 dark:text-sky-300" : "bg-muted text-muted-foreground",
			)}
			title={
				badge.kind === "branch" && badge.synced
					? t("git.syncedWith", { name: badge.name, remote: badge.synced })
					: badge.name
			}
		>
			<Icon className="size-3 shrink-0" />
			<span className="truncate">{badge.name}</span>
			{badge.kind === "branch" && badge.synced && <Cloud className="size-3 shrink-0 opacity-70" />}
		</span>
	);
}

function CommitFiles({
	cwd,
	repoRoot,
	commit,
	lastKey,
	onSelect,
}: {
	cwd: string;
	repoRoot: string;
	commit: GitCommit;
	lastKey?: string;
	onSelect: Select;
}) {
	const { t } = useTranslation();
	const openFile = useSidePanel((s) => s.openFile);
	const openFileHistory = useSidePanel((s) => s.openFileHistory);
	const { isLocalDesktop, revealLocalPath } = useDesktopActions();
	const [result, setResult] = useState<Load<MethodResult<"git.commitDiff">>>({ status: "loading" });
	const [attempt, retry] = useState(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: attempt retries the same immutable commit
	useEffect(() => {
		let live = true;
		setResult({ status: "loading" });
		getClient()
			.request("git.commitDiff", { repoRoot, hash: commit.hash })
			.then(
				(value) => {
					if (live) setResult({ status: "ready", value });
				},
				(error) => {
					if (live) setResult({ status: "error", message: errorText(error) });
				},
			);
		return () => {
			live = false;
		};
	}, [repoRoot, commit.hash, attempt]);

	const targets = useMemo(
		() =>
			result.status === "ready"
				? result.value.diffs.map((diff): DiffTarget => {
						const info = commitFileInfo(diff.diff);
						return {
							source: "commit",
							key: `commit:${commit.hash}:${diff.path}`,
							repoRoot,
							commit,
							diff: { ...diff, diff: unifiedToDisplay(diff.diff) || diff.diff },
							kind: info.kind,
							origPath: info.origPath,
						};
					})
				: [],
		[result, commit, repoRoot],
	);

	const meta = `${commit.shortHash} · ${commit.authorName} · ${new Date(commit.authoredAt).toLocaleString()}`;
	return (
		<div className="pb-1">
			<p className="truncate py-0.5 pr-3 pl-10 font-mono text-xs text-muted-foreground" title={commit.hash}>
				{meta}
			</p>
			{result.status === "loading" ? (
				<p className="py-0.5 pl-10 text-xs text-muted-foreground">{t("common.loading")}</p>
			) : result.status === "error" ? (
				<div className="flex items-center gap-2 py-0.5 pr-3 pl-10 text-xs text-destructive">
					<span className="min-w-0 flex-1 truncate">{result.message}</span>
					<Button size="xs" variant="ghost" onClick={() => retry((n) => n + 1)}>
						{t("files.refresh")}
					</Button>
				</div>
			) : (
				<>
					{result.value.truncated && (
						<p className="py-0.5 pr-3 pl-10 text-xs text-muted-foreground">{t("git.diffTruncated")}</p>
					)}
					{targets.length === 0 && <p className="py-0.5 pl-10 text-xs text-muted-foreground">{t("git.noDiff")}</p>}
					{targets.map(
						(target, index) =>
							target.source === "commit" && (
								<FileRow
									key={target.key}
									path={target.diff.path}
									origPath={target.origPath}
									kind={target.kind}
									stats={diffStats(target.diff.diff)}
									active={target.key === lastKey}
									indent="pl-10"
									onSelect={() => onSelect(targets, index)}
									menu={
										<ContextMenuContent>
											<ContextMenuItem onSelect={() => onSelect(targets, index)}>{t("git.openDiff")}</ContextMenuItem>
											<ContextMenuItem
												onSelect={() =>
													void openWorkspaceFile(cwd, target.repoRoot, target.diff.path, true, openFile, t)
												}
											>
												{t("git.openCurrentFile")}
											</ContextMenuItem>
											<ContextMenuItem
												onSelect={() =>
													openFileHistory(cwd, joinPath(target.repoRoot, target.diff.path), {
														repoRoot: target.repoRoot,
														repoPath: target.diff.path,
													})
												}
											>
												{t("files.viewGitHistory")}
											</ContextMenuItem>
											<ContextMenuSeparator />
											<ContextMenuItem
												onSelect={() => copyToClipboard(target.diff.path, t("files.pathCopied"), t("chat.copyFailed"))}
											>
												{t("files.copyRelativePath")}
											</ContextMenuItem>
											<ContextMenuItem
												onSelect={() =>
													copyToClipboard(
														joinPath(target.repoRoot, target.diff.path),
														t("files.pathCopied"),
														t("chat.copyFailed"),
													)
												}
											>
												{t("files.copyAbsolutePath")}
											</ContextMenuItem>
											{isLocalDesktop && (
												<>
													<ContextMenuSeparator />
													<ContextMenuItem
														onSelect={() => void revealLocalPath(joinPath(target.repoRoot, target.diff.path))}
													>
														{t("files.revealInExplorer")}
													</ContextMenuItem>
												</>
											)}
										</ContextMenuContent>
									}
								/>
							),
					)}
				</>
			)}
		</div>
	);
}

// ---------------------------------------------------------------------------
// Full-height diff of one file
// ---------------------------------------------------------------------------

function DiffDetail({
	cwd,
	target,
	index,
	total,
	onMove,
	onBack,
}: {
	cwd: string;
	target: DiffTarget;
	index: number;
	total: number;
	onMove: (index: number) => void;
	onBack: () => void;
}) {
	const { t } = useTranslation();
	const openFile = useSidePanel((s) => s.openFile);
	const path = target.source === "work" ? target.file.path : target.diff.path;
	const [name, dir] = splitPath(path);
	const [diff, setDiff] = useState<Load<{ diffs: FileDiff[]; truncated?: boolean }>>(
		target.source === "commit" ? { status: "ready", value: { diffs: [target.diff] } } : { status: "loading" },
	);
	const back = useRef<HTMLButtonElement>(null);

	const loadWork = useCallback(async () => {
		if (target.source !== "work") return undefined;
		try {
			const result = await getClient().request("git.diff", {
				repoRoot: target.repoRoot,
				path: target.file.path,
				staged: target.staged,
			});
			// DiffView reads pi's display format; git.diff sends unified diffs.
			const value = { ...result, diffs: result.diffs.map((d) => ({ ...d, diff: unifiedToDisplay(d.diff) })) };
			setDiff({ status: "ready", value });
			return value.diffs;
		} catch (error) {
			setDiff({ status: "error", message: errorText(error) });
			return undefined;
		}
	}, [target]);

	useEffect(() => {
		if (target.source === "commit") setDiff({ status: "ready", value: { diffs: [target.diff] } });
		else {
			setDiff({ status: "loading" });
			void loadWork();
		}
		back.current?.focus();
	}, [target, loadWork]);
	useGitRefresh(target.source === "work" ? target.repoRoot : undefined, loadWork);

	const context =
		target.source === "work" ? t(`git.group.${target.group}`) : `${target.commit.shortHash} · ${target.commit.subject}`;
	const review: DiffReview = {
		cwd,
		path: joinPath(target.repoRoot, path),
		...(target.source === "work"
			? {
					diffKey: `${target.repoRoot}\0${path}\0${target.staged ? "staged" : "unstaged"}`,
					label: target.staged ? t("review.staged") : t("review.unstaged"),
				}
			: {
					diffKey: `${target.repoRoot}\0${path}\0${target.commit.hash}`,
					label: t("review.commit", { hash: target.commit.shortHash }),
				}),
	};
	const [opening, setOpening] = useState(false);
	const canOpen = target.source === "commit" || (target.source === "work" && target.kind !== "deleted");
	const openInFiles = async () => {
		if (opening || !canOpen) return;
		if (target.source === "work") {
			const diffs = diff.status === "ready" ? diff.value.diffs : await loadWork();
			openFile(cwd, { target: target.file.path, cwd: target.repoRoot, diffs });
			return;
		}
		setOpening(true);
		try {
			await getClient().request("fs.readFile", { target: target.diff.path, cwd: target.repoRoot });
			openFile(cwd, { target: target.diff.path, cwd: target.repoRoot });
		} catch (error) {
			if (error instanceof AgentClientError && error.code === "not_found") {
				toast.error(t("git.fileNotInWorkspace"));
			} else {
				toast.error(t("files.error", { error: errorText(error) }));
			}
		} finally {
			setOpening(false);
		}
	};

	return (
		<section
			aria-label={path}
			className="flex min-h-0 flex-1 flex-col"
			onKeyDown={(e) => {
				if (e.nativeEvent.isComposing) return;
				// Esc goes back to the list first; the panel closes on the next one.
				if (e.key === "Escape") {
					e.stopPropagation();
					onBack();
				} else if (e.altKey && e.key === "ArrowDown" && index < total - 1) onMove(index + 1);
				else if (e.altKey && e.key === "ArrowUp" && index > 0) onMove(index - 1);
			}}
		>
			<div className="flex h-10 shrink-0 items-center gap-1 border-b pr-1.5 pl-1">
				<Button
					ref={back}
					variant="ghost"
					size="icon-xs"
					aria-label={t("git.backToList")}
					title={t("git.backToList")}
					onClick={onBack}
				>
					<ArrowLeft />
				</Button>
				<div className="min-w-0 flex-1 leading-tight" title={path}>
					<div className="flex items-center gap-1.5">
						<span className="truncate text-sm font-medium">{name}</span>
						<KindLetter kind={target.kind} conflicted={target.source === "work" && target.file.conflicted} />
					</div>
					<div className="truncate text-xs text-muted-foreground">{[context, dir].filter(Boolean).join(" · ")}</div>
				</div>
				{total > 1 && (
					<>
						<span className="px-1 text-xs text-muted-foreground tabular-nums">
							{index + 1}/{total}
						</span>
						<Button
							variant="ghost"
							size="icon-xs"
							aria-label={t("git.previousFile")}
							title={`${t("git.previousFile")} (Alt+↑)`}
							disabled={index === 0}
							onClick={() => onMove(index - 1)}
						>
							<ChevronUp />
						</Button>
						<Button
							variant="ghost"
							size="icon-xs"
							aria-label={t("git.nextFile")}
							title={`${t("git.nextFile")} (Alt+↓)`}
							disabled={index === total - 1}
							onClick={() => onMove(index + 1)}
						>
							<ChevronDown />
						</Button>
					</>
				)}
				{canOpen && (
					<Button
						variant="ghost"
						size="icon-xs"
						disabled={opening}
						aria-label={`${t("git.openCurrentFile")}: ${path}`}
						title={t("git.openCurrentFile")}
						onClick={() => void openInFiles()}
					>
						<ExternalLink />
					</Button>
				)}
			</div>
			<div className="min-h-0 flex-1 overflow-auto">
				{diff.status === "loading" ? (
					<Note>{t("common.loading")}</Note>
				) : diff.status === "error" ? (
					<Note tone="error">{diff.message}</Note>
				) : diff.value.diffs.length === 0 ? (
					<Note>{t("git.noDiff")}</Note>
				) : (
					<>
						{diff.value.truncated && <Note>{t("git.diffTruncated")}</Note>}
						{diff.value.diffs.map((d, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: diffs of one path have no other identity
							<DiffView key={i} diff={d.diff} review={review} className="overflow-visible rounded-none border-0" />
						))}
					</>
				)}
			</div>
		</section>
	);
}

function Note({ tone, children }: { tone?: "error"; children: ReactNode }) {
	return (
		<p className={cn("px-3 py-2 text-xs text-muted-foreground", tone === "error" && "text-destructive")}>{children}</p>
	);
}

function parentDirOf(path: string): string {
	const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
	return idx > 0 ? path.slice(0, idx) : path;
}

function relativeToRepo(repoRoot: string, filePath: string): string {
	const normRoot = repoRoot.replace(/\\/g, "/").replace(/\/+$/, "");
	const normFile = filePath.replace(/\\/g, "/");
	if (normFile.startsWith(`${normRoot}/`)) return normFile.slice(normRoot.length + 1);
	return basename(filePath);
}

function FileHistoryView({
	cwd,
	filePath,
	initialRepoRoot,
	initialRepoPath,
	onBack,
}: {
	cwd: string;
	filePath: string;
	initialRepoRoot?: string;
	initialRepoPath?: string;
	onBack: () => void;
}) {
	const { t } = useTranslation();
	const [repoRoot, setRepoRoot] = useState<string | null | undefined>(initialRepoRoot);
	const [commits, setCommits] = useState<GitCommit[]>([]);
	const [hasMore, setHasMore] = useState(false);
	const [loadingMore, setLoadingMore] = useState(false);
	// Guards against a second click before the state update lands (both would use the same cursor).
	const loadingMoreRef = useRef(false);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string>();
	const [selectedCommit, setSelectedCommit] = useState<GitCommit>();
	const [diff, setDiff] = useState<Load<MethodResult<"git.commitDiff">>>();

	useEffect(() => {
		let live = true;
		setLoading(true);
		setError(undefined);
		setSelectedCommit(undefined);
		setCommits([]);
		void (async () => {
			try {
				let root = initialRepoRoot ?? null;
				if (!root) {
					const repos = await getClient().request("git.repositories", { cwd: parentDirOf(filePath) });
					if (!live) return;
					root = repos.repositories[0]?.root ?? null;
				}
				setRepoRoot(root);
				if (!root) {
					setLoading(false);
					return;
				}
				// The backend resolves the absolute path through symlinks against its canonical root.
				const res = await getClient().request("git.log", {
					repoRoot: root,
					path: initialRepoPath ?? filePath,
					limit: LOG_PAGE,
				});
				if (!live) return;
				setCommits(res.commits);
				setHasMore(res.hasMore);
			} catch (err) {
				if (live) setError(errorText(err));
			} finally {
				if (live) setLoading(false);
			}
		})();
		return () => {
			live = false;
		};
	}, [filePath, initialRepoRoot, initialRepoPath]);

	const loadMore = async () => {
		if (!repoRoot || commits.length === 0 || loadingMoreRef.current) return;
		const last = commits[commits.length - 1]!;
		loadingMoreRef.current = true;
		setLoadingMore(true);
		try {
			const res = await getClient().request("git.log", {
				repoRoot,
				path: initialRepoPath ?? filePath,
				limit: LOG_PAGE,
				before: last.hash,
			});
			setCommits((prev) => [...prev, ...res.commits]);
			setHasMore(res.hasMore);
		} catch (err) {
			toast.error(errorText(err));
		} finally {
			loadingMoreRef.current = false;
			setLoadingMore(false);
		}
	};

	useEffect(() => {
		if (!selectedCommit || !repoRoot) {
			setDiff(undefined);
			return;
		}
		let live = true;
		setDiff({ status: "loading" });
		void getClient()
			.request("git.commitDiff", {
				repoRoot,
				hash: selectedCommit.hash,
				// The file's name in that commit (before a rename it differs from today's).
				path: selectedCommit.path ?? initialRepoPath ?? relativeToRepo(repoRoot, filePath),
			})
			.then((value) => {
				if (live) setDiff({ status: "ready", value });
			})
			.catch((err) => {
				if (live) setDiff({ status: "error", message: errorText(err) });
			});
		return () => {
			live = false;
		};
	}, [selectedCommit, repoRoot, filePath, initialRepoPath]);

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex h-8 shrink-0 items-center gap-1 border-b px-2">
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label={t("common.back")}
					title={t("common.back")}
					onClick={() => (selectedCommit ? setSelectedCommit(undefined) : onBack())}
				>
					<ArrowLeft />
				</Button>
				<span className="min-w-0 flex-1 truncate text-xs font-medium" title={filePath}>
					{selectedCommit
						? `${selectedCommit.shortHash} — ${selectedCommit.subject}`
						: `${t("git.fileHistory")}: ${basename(filePath)}`}
				</span>
			</div>
			<div className="min-h-0 flex-1 overflow-auto">
				{selectedCommit ? (
					diff?.status === "loading" ? (
						<Note>{t("common.loading")}</Note>
					) : diff?.status === "error" ? (
						<Note tone="error">{diff.message}</Note>
					) : diff?.status === "ready" ? (
						diff.value.diffs.length === 0 ? (
							<Note>{t("git.noDiff")}</Note>
						) : (
							diff.value.diffs.map((d, i) => (
								<DiffView
									// biome-ignore lint/suspicious/noArrayIndexKey: diffs of one path have no other identity
									key={i}
									diff={d.diff}
									review={
										repoRoot
											? {
													cwd,
													path: joinPath(repoRoot, d.path),
													diffKey: `${repoRoot}\0${d.path}\0${selectedCommit.hash}`,
													label: t("review.commit", { hash: selectedCommit.shortHash }),
												}
											: undefined
									}
									className="overflow-visible rounded-none border-0"
								/>
							))
						)
					) : null
				) : loading ? (
					<Note>{t("common.loading")}</Note>
				) : error ? (
					<Note tone="error">{error}</Note>
				) : repoRoot === null ? (
					<Note>{t("git.notInRepoForFile")}</Note>
				) : commits.length === 0 ? (
					<Note>{t("git.noFileHistory")}</Note>
				) : (
					<div className="divide-y">
						{commits.map((c) => (
							<ContextMenu key={c.hash}>
								<ContextMenuTrigger asChild>
									<button
										type="button"
										onClick={() => setSelectedCommit(c)}
										className="flex w-full flex-col gap-0.5 px-3 py-2 text-left hover:bg-muted/60 data-[state=open]:bg-muted"
									>
										<div className="flex items-center gap-2">
											<span className="truncate text-xs font-medium">{c.subject}</span>
										</div>
										<div className="flex items-center gap-2 text-[11px] text-muted-foreground">
											<span className="font-mono">{c.shortHash}</span>
											<span className="truncate">{c.authorName}</span>
											<span className="ml-auto shrink-0">{relativeTime(c.authoredAt)}</span>
										</div>
									</button>
								</ContextMenuTrigger>
								<ContextMenuContent>
									<ContextMenuItem onSelect={() => setSelectedCommit(c)}>{t("git.openDiff")}</ContextMenuItem>
									<ContextMenuSeparator />
									<CommitCopyItems commit={c} />
								</ContextMenuContent>
							</ContextMenu>
						))}
						{hasMore && (
							<div className="p-2 text-center">
								<Button variant="ghost" size="xs" disabled={loadingMore} onClick={() => void loadMore()}>
									{loadingMore ? t("common.loading") : t("git.loadMore")}
								</Button>
							</div>
						)}
					</div>
				)}
			</div>
		</div>
	);
}
