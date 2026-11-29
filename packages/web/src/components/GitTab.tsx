import type {
	FileDiff,
	GitChangeKind,
	GitCommit,
	GitFileStatus,
	GitRepositoryRef,
	GitStatus,
	MethodResult,
} from "@argon/shared";
import { ArrowDown, ArrowUp, ChevronRight, FileSearch, GitBranch, RotateCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { DiffView } from "@/components/DiffView";
import { Button } from "@/components/ui/button";
import { basename, relativeTime } from "@/lib/format";
import { unifiedToDisplay } from "@/lib/unified-diff";
import { cn } from "@/lib/utils";
import { getClient, useApp } from "@/stores/app";
import { cwdPanel, useSidePanel } from "@/stores/side-panel";

/** While the tab is shown, re-read status this often too: fs.watch misses edits made outside git and turns. */
const POLL_MS = 10_000;
const LOG_PAGE = 20;

type Load<T> = { status: "loading"; value?: T } | { status: "ready"; value: T } | { status: "error"; message: string };

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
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

/**
 * The Git tab of the side panel (decisions D26, docs/git.md P1): read-only status, diffs and recent
 * commits of the repositories at and below the session cwd.
 */
export function GitTab({ cwd }: { cwd: string }) {
	const { t } = useTranslation();
	const [repos, setRepos] = useState<Load<{ repositories: GitRepositoryRef[]; truncated?: boolean }>>({
		status: "loading",
	});

	const scan = useCallback(async () => {
		setRepos((current) => (current.status === "ready" ? { status: "loading", value: current.value } : current));
		try {
			setRepos({ status: "ready", value: await getClient().request("git.repositories", { cwd }) });
		} catch (error) {
			setRepos({ status: "error", message: errorText(error) });
		}
	}, [cwd]);

	useEffect(() => {
		setRepos({ status: "loading" });
		void scan();
	}, [scan]);

	const list = repos.status === "error" ? undefined : repos.value;
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex h-8 shrink-0 items-center gap-1 border-b pr-1.5 pl-3">
				<span className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
					{list ? t("git.repositories", { count: list.repositories.length }) : t("git.title")}
				</span>
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label={t("git.rescan")}
					title={t("git.rescan")}
					onClick={() => void scan()}
				>
					<RotateCw />
				</Button>
			</div>
			<div className="min-h-0 flex-1 overflow-auto">
				{repos.status === "error" ? (
					<Note tone="error">{repos.message}</Note>
				) : !list ? (
					<Note>{t("common.loading")}</Note>
				) : list.repositories.length === 0 ? (
					<Note>{t("git.noRepository")}</Note>
				) : (
					<>
						{list.repositories.map((repo) => (
							<RepositorySection key={repo.root} cwd={cwd} repo={repo} single={list.repositories.length === 1} />
						))}
						{list.truncated && <Note>{t("git.moreRepositories")}</Note>}
					</>
				)}
			</div>
		</div>
	);
}

function RepositorySection({ cwd, repo, single }: { cwd: string; repo: GitRepositoryRef; single: boolean }) {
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
			{!single && (
				<button
					type="button"
					aria-expanded={open}
					onClick={() => setGitCollapsed(cwd, repo.root, open)}
					className="flex h-8 w-full items-center gap-1.5 px-2 text-left text-sm font-medium hover:bg-muted"
					title={repo.root}
				>
					<ChevronRight
						className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")}
					/>
					<span className="min-w-0 truncate">{name}</span>
					{value?.branch && <BranchLabel status={value} />}
					{value && value.files.length > 0 && (
						<span className="ml-auto shrink-0 rounded bg-muted px-1.5 text-xs text-muted-foreground tabular-nums">
							{value.files.length}
						</span>
					)}
				</button>
			)}
			{open && (
				<div className={cn("pb-2", !single && "pl-3")}>
					{status.status === "error" ? (
						<Note tone="error">{status.message}</Note>
					) : !value ? (
						<Note>{t("common.loading")}</Note>
					) : (
						<>
							<RepositoryHeader status={value} showBranch={single} />
							<Changes cwd={cwd} status={value} />
							<RecentCommits repoRoot={repo.root} version={logVersion} />
						</>
					)}
				</div>
			)}
		</section>
	);
}

function BranchLabel({ status }: { status: GitStatus }) {
	return (
		<span className="flex min-w-0 shrink items-center gap-1 text-xs font-normal text-muted-foreground">
			<GitBranch className="size-3 shrink-0" />
			<span className="truncate">{status.branch}</span>
		</span>
	);
}

function RepositoryHeader({ status, showBranch }: { status: GitStatus; showBranch: boolean }) {
	const { t } = useTranslation();
	const details = [
		status.operation && t(`git.operation.${status.operation}`),
		status.worktreeOf && t("git.worktreeOf", { path: basename(status.worktreeOf) }),
	].filter(Boolean);
	return (
		<div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs text-muted-foreground">
			{showBranch && (
				<span className="flex min-w-0 items-center gap-1 text-sm font-medium text-foreground">
					<GitBranch className="size-3.5 shrink-0" />
					<span className="truncate">{status.branch ?? t("git.detached", { head: status.head ?? "" })}</span>
				</span>
			)}
			{!showBranch && !status.branch && <span>{t("git.detached", { head: status.head ?? "" })}</span>}
			{status.upstream && (
				<span className="flex items-center gap-1.5 tabular-nums" title={status.upstream}>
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
					{!status.ahead && !status.behind && t("git.upToDate")}
				</span>
			)}
			{details.map((detail) => (
				<span key={detail} className="rounded bg-amber-500/15 px-1.5 text-amber-700 dark:text-amber-300">
					{detail}
				</span>
			))}
		</div>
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

function Changes({ cwd, status }: { cwd: string; status: GitStatus }) {
	const { t } = useTranslation();
	const list = groups(status.files);
	if (list.length === 0) return <Note>{t("git.clean")}</Note>;
	return (
		<div className="space-y-2">
			{list.map((group) => (
				<div key={group.id}>
					<div className="px-3 py-1 text-xs font-medium text-muted-foreground">
						{t(`git.group.${group.id}`)} <span className="tabular-nums">{group.files.length}</span>
					</div>
					{group.files.map((file) => (
						<ChangeRow
							key={`${group.id}:${file.path}`}
							cwd={cwd}
							repoRoot={status.root}
							file={file}
							staged={group.staged}
							kind={group.id === "untracked" ? "untracked" : group.staged ? file.staged : file.unstaged}
						/>
					))}
				</div>
			))}
			{status.truncated && <Note>{t("git.truncated")}</Note>}
		</div>
	);
}

type ChangeKind = GitChangeKind | "untracked";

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
};

function ChangeRow({
	cwd,
	repoRoot,
	file,
	staged,
	kind,
}: {
	cwd: string;
	repoRoot: string;
	file: GitFileStatus;
	staged: boolean;
	kind: ChangeKind | undefined;
}) {
	const { t } = useTranslation();
	const openFile = useSidePanel((s) => s.openFile);
	const [expanded, setExpanded] = useState(false);
	const [diff, setDiff] = useState<Load<{ diffs: FileDiff[]; truncated?: boolean }>>({ status: "loading" });
	const name = basename(file.path);
	const dir = file.path.length > name.length ? file.path.slice(0, file.path.length - name.length - 1) : "";
	const letter = file.conflicted ? "!" : kind ? KIND_LETTER[kind] : "?";

	const loadDiff = useCallback(async () => {
		try {
			const result = await getClient().request("git.diff", { repoRoot, path: file.path, staged });
			// DiffView reads pi's display format; git.diff sends unified diffs.
			const value = { ...result, diffs: result.diffs.map((d) => ({ ...d, diff: unifiedToDisplay(d.diff) })) };
			setDiff({ status: "ready", value });
			return value.diffs;
		} catch (error) {
			setDiff({ status: "error", message: errorText(error) });
			return undefined;
		}
	}, [repoRoot, file.path, staged]);

	// Reload an expanded diff whenever the row's status object changes (every refresh).
	// biome-ignore lint/correctness/useExhaustiveDependencies: `file` identity marks a refresh
	useEffect(() => {
		if (expanded) void loadDiff();
	}, [expanded, loadDiff, file]);

	const openInFiles = async () => {
		const diffs = diff.status === "ready" ? diff.value.diffs : await loadDiff();
		openFile(cwd, { target: file.path, cwd: repoRoot, diffs });
	};

	return (
		<div>
			<div className="group flex h-7 items-center gap-1 pr-1.5 pl-2 text-sm hover:bg-muted">
				<button
					type="button"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
					className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
					title={file.origPath ? `${file.origPath} → ${file.path}` : file.path}
				>
					<ChevronRight
						className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", expanded && "rotate-90")}
					/>
					<span className="min-w-0 shrink truncate">{name}</span>
					{dir && <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{dir}</span>}
				</button>
				{kind !== "deleted" && (
					<Button
						variant="ghost"
						size="icon-xs"
						aria-label={`${t("files.open")}: ${file.path}`}
						title={t("files.open")}
						onClick={() => void openInFiles()}
						className="shrink-0 text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
					>
						<FileSearch />
					</Button>
				)}
				<span
					className={cn(
						"w-4 shrink-0 text-center font-mono text-xs font-semibold",
						file.conflicted ? "text-red-600 dark:text-red-400" : (kind && KIND_COLOR[kind]) || "text-muted-foreground",
					)}
					title={file.conflicted ? t("git.group.conflicted") : kind && t(`git.kind.${kind}`)}
				>
					{letter}
				</span>
			</div>
			{expanded && (
				<div className="px-2 pt-1 pb-2">
					{diff.status === "loading" ? (
						<Note>{t("common.loading")}</Note>
					) : diff.status === "error" ? (
						<Note tone="error">{diff.message}</Note>
					) : diff.value.diffs.length === 0 ? (
						<Note>{t("git.noDiff")}</Note>
					) : (
						diff.value.diffs.map((d, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: diffs of one path have no other identity
							<DiffView key={i} diff={d.diff} className="max-h-96" />
						))
					)}
				</div>
			)}
		</div>
	);
}

function RecentCommits({ repoRoot, version }: { repoRoot: string; version: number }) {
	const { t } = useTranslation();
	const [history, setHistory] = useState<MethodResult<"git.log">>();
	const commits = history?.commits;
	const hasMore = history?.hasMore;
	const [error, setError] = useState<string>();
	const [loadingMore, setLoadingMore] = useState(false);
	const generation = useRef(0);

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

	const more = async () => {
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
		<div className="mt-3">
			<div className="px-3 py-1 text-xs font-medium text-muted-foreground">{t("git.recentCommits")}</div>
			{error ? (
				<Note tone="error">{error}</Note>
			) : !commits ? (
				<Note>{t("common.loading")}</Note>
			) : commits.length === 0 ? (
				<Note>{t("git.noCommits")}</Note>
			) : (
				<ol>
					{commits.map((commit) => (
						<CommitRow key={commit.hash} repoRoot={repoRoot} commit={commit} />
					))}
				</ol>
			)}
			{hasMore && !error && (
				<div className="px-3 pt-1">
					<Button variant="ghost" size="xs" disabled={loadingMore} onClick={() => void more()}>
						{t("git.loadMore")}
					</Button>
				</div>
			)}
		</div>
	);
}

function CommitRow({ repoRoot, commit }: { repoRoot: string; commit: GitCommit }) {
	const supported = useApp(
		(s) => s.connection?.status === "connected" && s.connection.capabilities.includes("git.commitDiff"),
	);
	const [expanded, setExpanded] = useState(false);
	return (
		<li>
			<button
				type="button"
				disabled={!supported}
				aria-expanded={expanded}
				onClick={() => setExpanded(!expanded)}
				className="flex w-full items-baseline gap-2 px-3 py-1 text-left text-sm enabled:hover:bg-muted"
				title={`${commit.hash}\n${commit.authorName}\n${new Date(commit.authoredAt).toLocaleString()}`}
			>
				{supported && <ChevronRight className={cn("size-3 shrink-0 self-center", expanded && "rotate-90")} />}
				<span className="shrink-0 font-mono text-xs text-muted-foreground">{commit.shortHash}</span>
				<span className="min-w-0 flex-1 truncate">
					{commit.refs?.map((ref) => (
						<span key={ref} className="mr-1.5 rounded bg-muted px-1 text-xs text-muted-foreground">
							{ref}
						</span>
					))}
					{commit.subject}
				</span>
				<span className="shrink-0 text-xs text-muted-foreground">{relativeTime(commit.authoredAt)}</span>
			</button>
			{expanded && supported && <CommitDetails repoRoot={repoRoot} commit={commit} />}
		</li>
	);
}

function CommitDetails({ repoRoot, commit }: { repoRoot: string; commit: GitCommit }) {
	const { t } = useTranslation();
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
	return (
		<div className="space-y-2 border-y bg-muted/20 px-3 py-2">
			<div className="break-words text-sm">{commit.subject}</div>
			<div className="break-all text-xs text-muted-foreground">
				{commit.hash}
				<br />
				{commit.authorName} · {new Date(commit.authoredAt).toLocaleString()}
			</div>
			{result.status === "loading" ? (
				<Note>{t("common.loading")}</Note>
			) : result.status === "error" ? (
				<>
					<Note tone="error">{result.message}</Note>
					<Button size="xs" variant="ghost" onClick={() => retry((n) => n + 1)}>
						{t("files.refresh")}
					</Button>
				</>
			) : (
				result.value && (
					<>
						<p className="text-xs text-muted-foreground">
							{result.value.parent
								? t("git.commitBase", { hash: result.value.parent.slice(0, 7) })
								: t("git.rootCommit")}
						</p>
						{result.value.truncated && <Note>{t("git.diffTruncated")}</Note>}
						{result.value.diffs.length === 0 && <Note>{t("git.noDiff")}</Note>}
						{result.value.diffs.map((diff) => (
							<details key={diff.path} className="rounded border">
								<summary className="cursor-pointer break-all px-2 py-1 font-mono text-xs">{diff.path}</summary>
								<DiffView diff={unifiedToDisplay(diff.diff) || diff.diff} className="max-h-96" />
							</details>
						))}
					</>
				)
			)}
		</div>
	);
}

function Note({ tone, children }: { tone?: "error"; children: React.ReactNode }) {
	return (
		<p className={cn("px-3 py-2 text-xs text-muted-foreground", tone === "error" && "text-destructive")}>{children}</p>
	);
}
