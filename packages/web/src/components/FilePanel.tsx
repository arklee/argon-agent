import { AgentClientError, type FileContent } from "@argon/shared";
import { code, type HighlightResult } from "@streamdown/code";
import {
	CaseSensitive,
	ChevronDown,
	ChevronUp,
	Copy,
	FileText,
	FolderTree,
	Link2,
	RotateCw,
	Search,
	WrapText,
	X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { VList, type VListHandle } from "virtua";
import { DiffStat, DiffView } from "@/components/DiffView";
import { FileIcon } from "@/components/FileIcon";
import { FileTree } from "@/components/FileTree";
import { Markdown } from "@/components/Markdown";
import { Button } from "@/components/ui/button";
import { formatBytes, isMarkdownPath, languageFor } from "@/lib/file-links";
import { coalescer, watchFileTree } from "@/lib/file-tree-refresh";
import { basename, displayPath } from "@/lib/format";
import { useShikiThemes } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { getClient, useApp } from "@/stores/app";
import { cwdPanel, type OpenFile, useSidePanel } from "@/stores/side-panel";

/** Above this many characters the file is shown without highlighting (Shiki runs on the main thread). */
const MAX_HIGHLIGHT_CHARS = 300_000;

type Token = HighlightResult["tokens"][number][number];
type Load = { status: "loading" } | { status: "ready"; content: FileContent } | { status: "error"; message: string };

/**
 * The files tab of the side panel (decisions D22, D26): the cwd's file tree and the files opened from
 * it or from the conversation, switched with a second row of tabs.
 */
export function FilesTab({ cwd }: { cwd: string }) {
	const { t } = useTranslation();
	const files = useSidePanel((s) => cwdPanel(s, cwd).files);
	const active = useSidePanel((s) => cwdPanel(s, cwd).active);
	const setActiveFile = useSidePanel((s) => s.setActiveFile);
	const closeFile = useSidePanel((s) => s.closeFile);
	const file = files.find((x) => x.key === active);

	return (
		<>
			<div className="flex h-9 shrink-0 items-stretch overflow-x-auto border-b [scrollbar-width:none]" role="tablist">
				<button
					type="button"
					role="tab"
					aria-selected={!file}
					aria-label={t("files.tree")}
					title={t("files.tree")}
					onClick={() => setActiveFile(cwd, undefined)}
					className={cn(
						"flex shrink-0 items-center border-r px-3 text-muted-foreground hover:text-foreground",
						!file && "bg-muted/60 text-foreground",
					)}
				>
					<FolderTree className="size-4" />
				</button>
				{files.map((x) => {
					const selected = x.key === file?.key;
					const name = basename(x.target);
					return (
						<div
							key={x.key}
							className={cn(
								"group flex max-w-48 shrink-0 items-center border-r text-sm text-muted-foreground hover:text-foreground",
								selected && "bg-muted/60 text-foreground",
							)}
						>
							<button
								type="button"
								role="tab"
								aria-selected={selected}
								title={x.target}
								onClick={() => setActiveFile(cwd, x.key)}
								onAuxClick={(e) => {
									if (e.button === 1) closeFile(cwd, x.key);
								}}
								className="flex h-full min-w-0 items-center gap-1.5 pr-1 pl-2.5"
							>
								<FileIcon name={name} className="size-3.5 shrink-0" />
								<span className="truncate">{name}</span>
							</button>
							<button
								type="button"
								aria-label={t("files.closeTab", { file: name })}
								title={t("files.close")}
								onClick={() => closeFile(cwd, x.key)}
								className={cn(
									"mr-1 rounded p-0.5 opacity-0 group-hover:opacity-100 hover:bg-muted focus-visible:opacity-100",
									selected && "opacity-100",
								)}
							>
								<X className="size-3.5" />
							</button>
						</div>
					);
				})}
			</div>
			<div className={cn("flex min-h-0 flex-1 flex-col", file && "hidden")}>
				<FileTree cwd={cwd} />
			</div>
			{file && <FilePanelContent key={file.key} file={file} sessionCwd={cwd} />}
		</>
	);
}

function FilePanelContent({ file, sessionCwd }: { file: OpenFile; sessionCwd: string }) {
	const { t } = useTranslation();
	const homeDir = useApp((s) => s.environment?.homeDir);
	const [load, setLoad] = useState<Load>({ status: "loading" });
	const [tab, setTab] = useState<"file" | "changes">("file");
	const [preview, setPreview] = useState(true);
	const [findOpen, setFindOpen] = useState(false);
	const wordWrap = useSidePanel((s) => s.wordWrap ?? true);
	const toggleWordWrap = useSidePanel((s) => s.toggleWordWrap);
	const setResolved = useSidePanel((s) => s.setResolved);
	const connected = useApp((s) => s.connection?.status === "connected");
	const request = useRef(0);
	// Size and mtime of the content on screen: polling then costs a stat instead of a full read.
	const known = useRef<{ size: number; modifiedAt: number }>(undefined);

	const fetchFile = useCallback(async () => {
		const id = request.current;
		setLoad((current) => (current.status === "ready" ? current : { status: "loading" }));
		try {
			const content = await getClient().request("fs.readFile", {
				target: file.target,
				cwd: file.cwd,
				...(known.current ? { ifChanged: known.current } : {}),
			});
			if (id !== request.current) return;
			known.current = { size: content.size, modifiedAt: content.modifiedAt };
			setResolved(sessionCwd, file.key, content.path);
			if ("unchanged" in content) return;
			// Older backends always send the content: keep the state object when nothing changed.
			setLoad((current) =>
				current.status === "ready" &&
				Object.entries(content).every(([key, value]) =>
					key === "image"
						? current.content.image?.data === content.image?.data &&
							current.content.image?.mimeType === content.image?.mimeType
						: current.content[key as keyof FileContent] === value,
				) &&
				Object.keys(current.content).length === Object.keys(content).length
					? current
					: { status: "ready", content },
			);
		} catch (error) {
			if (id !== request.current) return;
			known.current = undefined;
			const message =
				error instanceof AgentClientError && error.code === "not_found"
					? t("files.notFound")
					: t("files.error", { error: error instanceof Error ? error.message : String(error) });
			setLoad({ status: "error", message });
		}
	}, [file.target, file.cwd, file.key, sessionCwd, setResolved, t]);

	useEffect(() => {
		if (!connected) return;
		// One read at a time; a refresh that lands mid-request reruns once afterwards.
		const reader = coalescer(fetchFile);
		reader.run(undefined);
		const stop = watchFileTree(
			getClient(),
			sessionCwd,
			(id) => useApp.getState().sessionStates[id]?.cwd,
			() => reader.run(undefined),
		);
		return () => {
			stop();
			reader.reset();
			request.current++;
		};
	}, [connected, sessionCwd, fetchFile]);

	const content = load.status === "ready" ? load.content : undefined;
	const path = content?.path ?? file.target;
	const diffs = file.diffs?.length ? file.diffs : undefined;
	const markdown = content?.kind === "text" && isMarkdownPath(content.path);
	const hasText = tab === "file" && content?.kind === "text" && content.text !== undefined;
	const isCodeView = hasText && !(markdown && preview);

	const copyPath = () =>
		navigator.clipboard.writeText(path).then(
			() => toast(t("files.pathCopied")),
			() => toast.error(t("chat.copyFailed")),
		);

	const copyContent = () => {
		if (content?.kind !== "text" || content.text === undefined) return;
		navigator.clipboard.writeText(content.text).then(
			() => toast(t("files.contentCopied")),
			() => toast.error(t("chat.copyFailed")),
		);
	};

	return (
		<>
			<div className="flex h-9 shrink-0 items-center gap-1 border-b pr-1.5 pl-3">
				<FileText className="mr-1 size-4 shrink-0 text-muted-foreground" />
				<div className="flex min-w-0 flex-1 items-baseline gap-2" title={path}>
					<span className="shrink-0 truncate text-sm font-medium">{basename(path)}</span>
					<span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{displayPath(path, homeDir)}</span>
				</div>
				{isCodeView && (
					<>
						<Button
							variant="ghost"
							size="icon-xs"
							aria-label={t("files.find")}
							title={t("files.find")}
							aria-pressed={findOpen}
							className={cn(findOpen && "bg-muted text-foreground")}
							onClick={() => setFindOpen((open) => !open)}
						>
							<Search />
						</Button>
						<Button
							variant="ghost"
							size="icon-xs"
							aria-label={t("files.wordWrap")}
							title={t("files.wordWrap")}
							aria-pressed={wordWrap}
							className={cn(wordWrap && "bg-muted text-foreground")}
							onClick={toggleWordWrap}
						>
							<WrapText />
						</Button>
					</>
				)}
				{hasText && (
					<Button
						variant="ghost"
						size="icon-xs"
						aria-label={t("files.copyContent")}
						title={t("files.copyContent")}
						onClick={copyContent}
					>
						<Copy />
					</Button>
				)}
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label={t("files.copyPath")}
					title={t("files.copyPath")}
					onClick={copyPath}
				>
					<Link2 />
				</Button>
				<Button
					variant="ghost"
					size="icon-xs"
					aria-label={t("files.refresh")}
					title={t("files.refresh")}
					onClick={() => void fetchFile()}
				>
					<RotateCw />
				</Button>
			</div>
			{(diffs || markdown || content?.truncated) && (
				<div className="flex shrink-0 items-center gap-1 border-b px-2 py-1 text-xs">
					{diffs && (
						<>
							<TabButton active={tab === "file"} onClick={() => setTab("file")}>
								{t("files.file")}
							</TabButton>
							<TabButton active={tab === "changes"} onClick={() => setTab("changes")}>
								{t("files.changes")}
								<DiffStat diffs={diffs} />
							</TabButton>
						</>
					)}
					<div className="flex-1" />
					{content?.truncated && tab === "file" && (
						<span className="truncate px-1 text-muted-foreground">
							{t("files.truncated", { size: formatBytes(content.size) })}
						</span>
					)}
					{markdown && tab === "file" && (
						<>
							<TabButton active={preview} onClick={() => setPreview(true)}>
								{t("files.preview")}
							</TabButton>
							<TabButton active={!preview} onClick={() => setPreview(false)}>
								{t("files.source")}
							</TabButton>
						</>
					)}
				</div>
			)}
			<div className="flex min-h-0 flex-1 flex-col">
				{tab === "changes" && diffs ? (
					<div className="space-y-3 overflow-auto p-3">
						{diffs.map((diff, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: a patch may name the same path twice
							<div key={i} className="space-y-1">
								{diffs.length > 1 && (
									<div className="truncate font-mono text-xs text-muted-foreground">{diff.path}</div>
								)}
								<DiffView diff={diff.diff} />
							</div>
						))}
					</div>
				) : load.status === "loading" ? (
					<Message>{t("common.loading")}</Message>
				) : load.status === "error" ? (
					<Message tone="error">{load.message}</Message>
				) : content?.kind === "image" ? (
					content.image ? (
						<div className="flex flex-1 items-center justify-center overflow-auto bg-muted/30 p-4">
							<img
								alt={basename(content.path)}
								src={`data:${content.image.mimeType};base64,${content.image.data}`}
								className="max-w-full object-contain"
							/>
						</div>
					) : (
						<Message>{t("files.imageTooLarge", { size: formatBytes(content.size) })}</Message>
					)
				) : content?.kind === "text" && content.text !== undefined ? (
					markdown && preview ? (
						// biome-ignore lint/a11y/noStaticElementInteractions: scoped Ctrl/Cmd+A selection inside preview
						<div
							tabIndex={-1}
							className="overflow-auto px-5 py-4 outline-none"
							onKeyDown={(e) => {
								if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "a") {
									e.preventDefault();
									e.stopPropagation();
									const selection = window.getSelection();
									if (selection) {
										const range = document.createRange();
										range.selectNodeContents(e.currentTarget);
										selection.removeAllRanges();
										selection.addRange(range);
									}
								}
							}}
						>
							<Markdown text={content.text} cwd={parentOf(content.path)} />
						</div>
					) : (
						<CodeLines
							content={content}
							text={content.text}
							nonce={file.nonce}
							wordWrap={wordWrap}
							findOpen={findOpen}
							onFindOpenChange={setFindOpen}
						/>
					)
				) : content ? (
					<Message>{t("files.binary", { size: formatBytes(content.size) })}</Message>
				) : null}
			</div>
		</>
	);
}

/** The directory of a backend path, for resolving links in a Markdown preview (string only, no IO). */
function parentOf(path: string): string {
	const index = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
	return index > 0 ? path.slice(0, index) : path;
}

function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
	return (
		<button
			type="button"
			aria-pressed={active}
			onClick={onClick}
			className={cn(
				"flex items-center gap-1.5 rounded px-2 py-0.5 text-muted-foreground hover:bg-muted hover:text-foreground",
				active && "bg-muted font-medium text-foreground",
			)}
		>
			{children}
		</button>
	);
}

function Message({ tone, children }: { tone?: "error"; children: React.ReactNode }) {
	return (
		<p className={cn("px-6 py-10 text-center text-sm text-muted-foreground", tone === "error" && "text-destructive")}>
			{children}
		</p>
	);
}

/** Shiki tokens per line for the file, once loaded; undefined while loading or when not highlighted. */
function useHighlighted(path: string, text: string): Token[][] | undefined {
	const shikiThemes = useShikiThemes();
	const [tokens, setTokens] = useState<Token[][]>();
	useEffect(() => {
		setTokens(undefined);
		if (text.length > MAX_HIGHLIGHT_CHARS) return;
		const language = languageFor(path, (name) => code.supportsLanguage(name as never));
		if (!language) return;
		let live = true;
		const result = code.highlight(
			{ code: text, language: language as never, themes: shikiThemes },
			(late) => live && setTokens(late.tokens),
		);
		if (result) setTokens(result.tokens);
		return () => {
			live = false;
		};
	}, [path, text, shikiThemes]);
	return tokens;
}

interface FindMatch {
	line: number;
	start: number;
	end: number;
	id: number;
}

const CodeLines = memo(function CodeLines({
	content,
	text,
	nonce,
	wordWrap,
	findOpen,
	onFindOpenChange,
}: {
	content: FileContent;
	text: string;
	nonce: number;
	wordWrap: boolean;
	findOpen: boolean;
	onFindOpenChange: (open: boolean) => void;
}) {
	const { t } = useTranslation();
	const lines = useMemo(() => {
		const split = text.split(/\r?\n/);
		if (split.length > 1 && split[split.length - 1] === "") split.pop();
		return split;
	}, [text]);
	const tokens = useHighlighted(content.path, text);
	const list = useRef<VListHandle>(null);
	const containerRef = useRef<HTMLDivElement>(null);
	const listWrapperRef = useRef<HTMLDivElement>(null);
	const findInputRef = useRef<HTMLInputElement>(null);
	const allSelectedRef = useRef(false);

	const first = content.line;
	const last = content.endLine ?? content.line;
	const scrolled = useRef<string | undefined>(undefined);
	const gutter = `${String(lines.length).length + 1}ch`;

	const [selectedLines, setSelectedLines] = useState<{ start: number; end: number } | undefined>(undefined);
	const [query, setQuery] = useState("");
	const [caseSensitive, setCaseSensitive] = useState(false);
	const [activeMatch, setActiveMatch] = useState(0);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reset user line selection when navigating to a new target/nonce
	useEffect(() => {
		setSelectedLines(undefined);
	}, [content.line, content.endLine, nonce]);

	useEffect(() => {
		if (!first || nonce < 0) return;
		const anchor = `${first}:${nonce}`;
		if (scrolled.current === anchor) return;
		const frame = requestAnimationFrame(() => {
			list.current?.scrollToIndex(Math.min(first, lines.length) - 1, { align: "center" });
			scrolled.current = anchor;
		});
		return () => cancelAnimationFrame(frame);
	}, [first, lines.length, nonce]);

	useEffect(() => {
		if (findOpen) {
			requestAnimationFrame(() => {
				findInputRef.current?.focus();
				findInputRef.current?.select();
			});
		}
	}, [findOpen]);

	const matches = useMemo<FindMatch[]>(() => {
		if (!findOpen || !query) return [];
		const needle = caseSensitive ? query : query.toLowerCase();
		const found: FindMatch[] = [];
		for (let i = 0; i < lines.length; i++) {
			const raw = lines[i]!;
			const haystack = caseSensitive ? raw : raw.toLowerCase();
			let pos = 0;
			while (pos <= haystack.length - needle.length) {
				const idx = haystack.indexOf(needle, pos);
				if (idx === -1) break;
				found.push({ line: i, start: idx, end: idx + needle.length, id: found.length });
				pos = idx + Math.max(1, needle.length);
			}
		}
		return found;
	}, [findOpen, query, caseSensitive, lines]);

	const matchesByLine = useMemo(() => {
		const map = new Map<number, FindMatch[]>();
		for (const m of matches) {
			const existing = map.get(m.line);
			if (existing) existing.push(m);
			else map.set(m.line, [m]);
		}
		return map;
	}, [matches]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reset active match index when search parameters or text change
	useEffect(() => {
		setActiveMatch(0);
	}, [query, caseSensitive, text]);

	useEffect(() => {
		if (!findOpen || matches.length === 0) return;
		const match = matches[activeMatch];
		if (match) {
			list.current?.scrollToIndex(match.line, { align: "center" });
		}
	}, [findOpen, matches, activeMatch]);

	const stepMatch = (delta: number) => {
		if (matches.length === 0) return;
		setActiveMatch((prev) => (prev + delta + matches.length) % matches.length);
	};

	const activeMatchId = matches[activeMatch]?.id;

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: scoped keyboard shortcuts (Ctrl+A, Ctrl+F, Copy) for code viewer
		<div
			ref={containerRef}
			tabIndex={-1}
			className="flex min-h-0 flex-1 flex-col outline-none"
			onKeyDown={(e) => {
				const target = e.target;
				const isInput = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
				if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "a" && !isInput) {
					e.preventDefault();
					e.stopPropagation();
					allSelectedRef.current = true;
					const selection = window.getSelection();
					if (selection && listWrapperRef.current) {
						const range = document.createRange();
						range.selectNodeContents(listWrapperRef.current);
						selection.removeAllRanges();
						selection.addRange(range);
					}
					return;
				}
				if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "f") {
					e.preventDefault();
					e.stopPropagation();
					onFindOpenChange(true);
					requestAnimationFrame(() => {
						findInputRef.current?.focus();
						findInputRef.current?.select();
					});
					return;
				}
				if (e.key === "Escape" && allSelectedRef.current && !isInput) {
					allSelectedRef.current = false;
					window.getSelection()?.removeAllRanges();
				}
			}}
			onCopy={(e) => {
				const target = e.target;
				const isInput = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
				if (allSelectedRef.current && !isInput) {
					e.preventDefault();
					e.clipboardData.setData("text/plain", text);
				}
			}}
		>
			{findOpen && (
				<div className="flex shrink-0 items-center gap-1 border-b bg-muted/30 px-2 py-1 text-xs">
					<input
						ref={findInputRef}
						type="text"
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder={t("files.findPlaceholder")}
						aria-label={t("files.find")}
						onKeyDown={(e) => {
							if (e.nativeEvent.isComposing) return;
							if (e.key === "Enter") {
								e.preventDefault();
								stepMatch(e.shiftKey ? -1 : 1);
							} else if (e.key === "Escape") {
								e.preventDefault();
								e.stopPropagation();
								onFindOpenChange(false);
								containerRef.current?.focus();
							}
						}}
						className="h-6 min-w-0 flex-1 rounded border bg-background px-2 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
					/>
					{query && (
						<span className="shrink-0 px-1 text-muted-foreground tabular-nums">
							{matches.length > 0
								? t("files.findMatches", { current: String(activeMatch + 1), total: String(matches.length) })
								: t("files.findNoMatches")}
						</span>
					)}
					<Button
						variant="ghost"
						size="icon-xs"
						aria-label={t("files.findCaseSensitive")}
						title={t("files.findCaseSensitive")}
						aria-pressed={caseSensitive}
						className={cn(caseSensitive && "bg-muted text-foreground")}
						onClick={() => setCaseSensitive((v) => !v)}
					>
						<CaseSensitive />
					</Button>
					<Button
						variant="ghost"
						size="icon-xs"
						aria-label={t("files.findPrev")}
						title={t("files.findPrev")}
						disabled={matches.length === 0}
						onClick={() => stepMatch(-1)}
					>
						<ChevronUp />
					</Button>
					<Button
						variant="ghost"
						size="icon-xs"
						aria-label={t("files.findNext")}
						title={t("files.findNext")}
						disabled={matches.length === 0}
						onClick={() => stepMatch(1)}
					>
						<ChevronDown />
					</Button>
					<Button
						variant="ghost"
						size="icon-xs"
						aria-label={t("files.closeFind")}
						title={t("files.closeFind")}
						onClick={() => {
							onFindOpenChange(false);
							containerRef.current?.focus();
						}}
					>
						<X />
					</Button>
				</div>
			)}
			{/* biome-ignore lint/a11y/noStaticElementInteractions: clear full-file selection flag on mouse interaction */}
			<div
				ref={listWrapperRef}
				className="flex min-h-0 flex-1 flex-col"
				onMouseDown={() => {
					allSelectedRef.current = false;
				}}
			>
				<VList
					ref={list}
					className={cn("flex-1 select-text py-2 font-mono fs-code leading-5", !wordWrap && "overflow-x-auto")}
				>
					{lines.map((line, i) => {
						const number = i + 1;
						const marked = selectedLines
							? number >= Math.min(selectedLines.start, selectedLines.end) &&
								number <= Math.max(selectedLines.start, selectedLines.end)
							: first !== undefined && last !== undefined && number >= first && number <= last;
						const lineMatches = matchesByLine.get(i);
						return (
							<div key={number} className={cn("flex", !wordWrap && "w-max min-w-full", marked && "bg-amber-500/15")}>
								{/* biome-ignore lint/a11y/noStaticElementInteractions: line number click/shift-click highlights line range */}
								{/* biome-ignore lint/a11y/useKeyWithClickEvents: line selection is pointer-driven */}
								<span
									onClick={(e) => {
										if (e.shiftKey && selectedLines) {
											setSelectedLines({ start: selectedLines.start, end: number });
										} else {
											setSelectedLines({ start: number, end: number });
										}
									}}
									className="shrink-0 cursor-pointer pr-3 text-right text-muted-foreground/60 select-none hover:text-foreground"
									style={{ width: gutter, minWidth: gutter, boxSizing: "content-box", paddingLeft: "0.75rem" }}
								>
									{number}
								</span>
								<span
									className={cn("min-w-0 flex-1 pr-4", wordWrap ? "whitespace-pre-wrap break-all" : "whitespace-pre")}
								>
									{lineMatches ? (
										<HighlightedMatches
											line={line}
											tokens={tokens?.[i]}
											matches={lineMatches}
											activeMatchId={activeMatchId}
										/>
									) : tokens?.[i] ? (
										<TokenLine tokens={tokens[i]} />
									) : (
										line || "​"
									)}
								</span>
							</div>
						);
					})}
				</VList>
			</div>
		</div>
	);
});

function HighlightedMatches({
	line,
	tokens,
	matches,
	activeMatchId,
}: {
	line: string;
	tokens?: Token[];
	matches: FindMatch[];
	activeMatchId?: number;
}) {
	if (!tokens) {
		const parts: React.ReactNode[] = [];
		let cursor = 0;
		for (const m of matches) {
			if (m.start > cursor) parts.push(line.slice(cursor, m.start));
			parts.push(
				<mark
					key={m.id}
					className={cn(
						"rounded-[2px] text-inherit",
						m.id === activeMatchId ? "bg-amber-500/70 text-foreground" : "bg-amber-400/35",
					)}
				>
					{line.slice(m.start, m.end)}
				</mark>,
			);
			cursor = m.end;
		}
		if (cursor < line.length) parts.push(line.slice(cursor));
		return <>{parts}</>;
	}

	const parts: React.ReactNode[] = [];
	let offset = 0;
	let matchIdx = 0;

	for (let ti = 0; ti < tokens.length; ti++) {
		const token = tokens[ti]!;
		const tokenStart = offset;
		const tokenEnd = offset + token.content.length;
		offset = tokenEnd;

		const style: Record<string, string> = {};
		if (token.color) style["--sdm-c"] = token.color;
		for (const [key, value] of Object.entries(token.htmlStyle ?? {})) {
			if (key === "color") style["--sdm-c"] = value;
			else if (key.startsWith("--")) style[key] = value;
			else if (key !== "background-color") style[key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = value;
		}

		let localCursor = 0;
		const tokenChildren: React.ReactNode[] = [];

		while (matchIdx < matches.length && matches[matchIdx]!.end <= tokenStart) {
			matchIdx++;
		}

		let scanIdx = matchIdx;
		while (scanIdx < matches.length && matches[scanIdx]!.start < tokenEnd) {
			const m = matches[scanIdx]!;
			const relStart = Math.max(0, m.start - tokenStart);
			const relEnd = Math.min(token.content.length, m.end - tokenStart);
			if (relStart > localCursor) {
				tokenChildren.push(token.content.slice(localCursor, relStart));
			}
			if (relEnd > relStart) {
				tokenChildren.push(
					<mark
						key={`${ti}-${m.id}`}
						className={cn(
							"rounded-[2px] text-inherit",
							m.id === activeMatchId ? "bg-amber-500/70 text-foreground" : "bg-amber-400/35",
						)}
					>
						{token.content.slice(relStart, relEnd)}
					</mark>,
				);
			}
			localCursor = Math.max(localCursor, relEnd);
			if (m.end <= tokenEnd) {
				scanIdx++;
			} else {
				break;
			}
		}

		if (localCursor < token.content.length) {
			tokenChildren.push(token.content.slice(localCursor));
		}

		parts.push(
			<span
				key={ti}
				className="text-[var(--sdm-c,inherit)] dark:text-[var(--shiki-dark,var(--sdm-c,inherit))]"
				style={style}
			>
				{tokenChildren}
			</span>,
		);
	}

	return <>{parts}</>;
}

function TokenLine({ tokens }: { tokens: Token[] }) {
	if (tokens.length === 0) return "​";
	return tokens.map((token, i) => {
		const style: Record<string, string> = {};
		if (token.color) style["--sdm-c"] = token.color;
		for (const [key, value] of Object.entries(token.htmlStyle ?? {})) {
			if (key === "color") style["--sdm-c"] = value;
			else if (key.startsWith("--")) style[key] = value;
			else if (key !== "background-color") style[key.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = value;
		}
		return (
			<span
				// biome-ignore lint/suspicious/noArrayIndexKey: tokens are positional
				key={i}
				className="text-[var(--sdm-c,inherit)] dark:text-[var(--shiki-dark,var(--sdm-c,inherit))]"
				style={style}
			>
				{token.content}
			</span>
		);
	});
}
