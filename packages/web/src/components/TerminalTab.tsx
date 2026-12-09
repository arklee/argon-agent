import type { TerminalInfo } from "@argon/shared";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { ArrowDown, ArrowUp, MessageSquarePlus, Plus, RotateCw, Search, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Input } from "@/components/ui/input";
import { insertIntoComposer } from "@/lib/composer-insert";
import { mac } from "@/lib/shortcuts";
import { getActiveScheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { getClient, useApp } from "@/stores/app";
import { cwdPanel, useSidePanel } from "@/stores/side-panel";

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * The terminal tab of the side panel (decisions D26): shells on the backend machine owned by the
 * session cwd, shared by every session and client with that cwd. Several per cwd, switched with a
 * second row of tabs; after a backend restart only their output is left.
 */
export function TerminalTab({ cwd }: { cwd: string }) {
	const { t } = useTranslation();
	const connected = useApp((s) => s.connection?.status === "connected");
	const canRename = useApp(
		(s) => s.connection?.status === "connected" && s.connection.capabilities.includes("terminal.rename"),
	);
	const active = useSidePanel((s) => cwdPanel(s, cwd).terminal);
	const setActiveTerminal = useSidePanel((s) => s.setActiveTerminal);
	const [terminals, setTerminals] = useState<TerminalInfo[]>();
	const [error, setError] = useState<string>();
	const [editingId, setEditingId] = useState<string>();
	const [editingTitle, setEditingTitle] = useState("");
	const [oscTitles, setOscTitles] = useState<Record<string, string>>({});
	const [searchOpenFor, setSearchOpenFor] = useState<string>();
	const autoCreated = useRef(false);

	const refresh = useCallback(async () => {
		try {
			const result = await getClient().request("terminal.list", { cwd });
			setTerminals(result.terminals);
			setError(undefined);
			return result.terminals;
		} catch (e) {
			setError(errorText(e));
			return undefined;
		}
	}, [cwd]);

	const create = useCallback(async () => {
		try {
			const info = await getClient().request("terminal.create", { cwd, cols: 80, rows: 24 });
			setTerminals((current) => [...(current ?? []).filter((x) => x.terminalId !== info.terminalId), info]);
			setActiveTerminal(cwd, info.terminalId);
		} catch (e) {
			toast.error(t("terminal.createFailed", { error: errorText(e) }));
		}
	}, [cwd, setActiveTerminal, t]);

	const close = async (terminalId: string) => {
		try {
			await getClient().request("terminal.close", { terminalId });
		} catch (e) {
			toast.error(errorText(e));
		}
		setTerminals((current) => current?.filter((x) => x.terminalId !== terminalId));
	};

	const commitRename = async (terminalId: string) => {
		const next = editingTitle.trim();
		setEditingId(undefined);
		const current = terminals?.find((x) => x.terminalId === terminalId);
		if (!current || next === current.title) return;
		try {
			const updated = await getClient().request("terminal.rename", { terminalId, title: next });
			setTerminals((list) => list?.map((x) => (x.terminalId === terminalId ? updated : x)));
		} catch (e) {
			toast.error(errorText(e));
		}
	};

	// First view of a cwd without terminals opens one, like an editor's terminal panel (the panel remounts
	// this tab per cwd).
	useEffect(() => {
		if (!connected) return;
		void refresh().then((list) => {
			if (list && list.length === 0 && !autoCreated.current) {
				autoCreated.current = true;
				void create();
			}
		});
		return getClient().onGlobalEvent((event) => {
			if (event.type === "terminals_changed" && event.cwd === cwd) void refresh();
		});
	}, [connected, cwd, refresh, create]);

	const shown = terminals?.find((x) => x.terminalId === active) ?? terminals?.at(-1);

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex h-9 shrink-0 items-stretch border-b">
				<div className="flex min-w-0 flex-1 items-stretch overflow-x-auto [scrollbar-width:none]" role="tablist">
					{terminals?.map((x, i) => {
						const selected = x.terminalId === shown?.terminalId;
						const osc = oscTitles[x.terminalId];
						const title = x.title || osc || t("terminal.untitled", { index: i + 1 });
						const isEditing = editingId === x.terminalId;
						return (
							<div
								key={x.terminalId}
								className={cn(
									"group flex max-w-48 shrink-0 items-center border-r text-sm text-muted-foreground hover:text-foreground",
									selected && "bg-muted/60 text-foreground",
									x.status === "exited" && "italic",
								)}
							>
								{isEditing ? (
									<Input
										autoFocus
										value={editingTitle}
										onChange={(e) => setEditingTitle(e.target.value)}
										onBlur={() => void commitRename(x.terminalId)}
										onKeyDown={(e) => {
											if (e.key === "Enter" && !e.nativeEvent.isComposing) {
												e.preventDefault();
												void commitRename(x.terminalId);
											} else if (e.key === "Escape") {
												e.preventDefault();
												setEditingId(undefined);
											}
										}}
										className="mx-1.5 h-6 w-28 px-1.5 text-xs"
									/>
								) : (
									<button
										type="button"
										role="tab"
										aria-selected={selected}
										title={
											x.status === "exited"
												? `${title} (${t("terminal.exited")})`
												: canRename
													? `${title} (${t("terminal.renameHint")})`
													: title
										}
										onClick={() => setActiveTerminal(cwd, x.terminalId)}
										onDoubleClick={() => {
											if (!canRename) return;
											setEditingId(x.terminalId);
											setEditingTitle(x.title || osc || "");
										}}
										onAuxClick={(e) => {
											if (e.button === 1) void close(x.terminalId);
										}}
										className="flex h-full min-w-0 items-center gap-1.5 pr-1 pl-2.5"
									>
										<span
											className={cn(
												"size-1.5 shrink-0 rounded-full",
												x.status === "running" ? "bg-emerald-500" : "bg-muted-foreground/40",
											)}
										/>
										<span className="truncate">{title}</span>
									</button>
								)}
								<button
									type="button"
									aria-label={t("terminal.close", { title })}
									title={t("terminal.close", { title })}
									onClick={() => void close(x.terminalId)}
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
				{shown && (
					<Button
						variant="ghost"
						size="icon-xs"
						className="my-auto ml-1"
						aria-label={t("terminal.search")}
						title={t("terminal.search")}
						onClick={() => setSearchOpenFor((cur) => (cur === shown.terminalId ? undefined : shown.terminalId))}
					>
						<Search />
					</Button>
				)}
				<Button
					variant="ghost"
					size="icon-xs"
					className="my-auto mr-1.5 ml-1"
					aria-label={t("terminal.new")}
					title={t("terminal.new")}
					onClick={() => void create()}
				>
					<Plus />
				</Button>
			</div>
			{error ? (
				<p className="px-4 py-6 text-center text-sm text-destructive">{error}</p>
			) : !terminals ? (
				<p className="px-4 py-6 text-center text-sm text-muted-foreground">{t("common.loading")}</p>
			) : terminals.length === 0 ? (
				<p className="px-4 py-6 text-center text-sm text-muted-foreground">{t("terminal.none")}</p>
			) : (
				// Every terminal stays mounted so switching keeps its screen; only the shown one is visible.
				terminals.map((x) => (
					<TerminalView
						key={x.terminalId}
						cwd={cwd}
						info={x}
						hidden={x.terminalId !== shown?.terminalId}
						searchOpen={searchOpenFor === x.terminalId}
						onOpenSearch={() => setSearchOpenFor(x.terminalId)}
						onCloseSearch={() => setSearchOpenFor(undefined)}
						onTitleChange={(title) =>
							setOscTitles((prev) => (prev[x.terminalId] === title ? prev : { ...prev, [x.terminalId]: title }))
						}
						onRestart={() => void create()}
					/>
				))
			)}
		</div>
	);
}

function readTheme() {
	const terminal = getActiveScheme().terminal;
	if (terminal) return { ...terminal };
	const styles = getComputedStyle(document.documentElement);
	const color = (name: string) => styles.getPropertyValue(name).trim();
	const dark = document.documentElement.classList.contains("dark");
	return {
		background: color("--background") || (dark ? "#0a0a0a" : "#ffffff"),
		foreground: color("--foreground") || (dark ? "#fafafa" : "#0a0a0a"),
		cursor: color("--foreground") || (dark ? "#fafafa" : "#0a0a0a"),
		selectionBackground: dark ? "#ffffff40" : "#00000030",
	};
}

const FILE_LINK_RE =
	/(?<![\w:/-])((?:\/|~\/|\.\.?\/)?(?:[\w.-]+\/)*[\w.-]+\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?)?)(?![\w/-])/g;

/** One terminal's screen: an xterm.js view kept in step with the backend by `seq`. */
function TerminalView({
	cwd,
	info,
	hidden,
	searchOpen,
	onOpenSearch,
	onCloseSearch,
	onTitleChange,
	onRestart,
}: {
	cwd: string;
	info: TerminalInfo;
	hidden: boolean;
	searchOpen: boolean;
	onOpenSearch: () => void;
	onCloseSearch: () => void;
	onTitleChange: (title: string) => void;
	onRestart: () => void;
}) {
	const { t } = useTranslation();
	const connected = useApp((s) => s.connection?.status === "connected");
	const host = useRef<HTMLDivElement>(null);
	const term = useRef<Terminal>(undefined);
	const fit = useRef<FitAddon>(undefined);
	const search = useRef<SearchAddon>(undefined);
	const searchInput = useRef<HTMLInputElement>(null);
	const [selection, setSelection] = useState("");
	const [searchQuery, setSearchQuery] = useState("");
	const [caseSensitive, setCaseSensitive] = useState(false);
	const [useRegex, setUseRegex] = useState(false);
	const running = info.status === "running";
	const runningRef = useRef(running);
	runningRef.current = running;
	const onOpenSearchRef = useRef(onOpenSearch);
	onOpenSearchRef.current = onOpenSearch;
	const onTitleChangeRef = useRef(onTitleChange);
	onTitleChangeRef.current = onTitleChange;

	// Create the xterm instance once per terminal.
	useEffect(() => {
		const element = host.current;
		if (!element) return;
		const instance = new Terminal({
			fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--code-font").trim() || "monospace",
			fontSize: 12.5,
			cursorBlink: true,
			scrollback: 5000,
			allowProposedApi: false,
			theme: readTheme(),
		});
		const fitAddon = new FitAddon();
		const searchAddon = new SearchAddon();
		const webLinksAddon = new WebLinksAddon();
		instance.loadAddon(fitAddon);
		instance.loadAddon(searchAddon);
		instance.loadAddon(webLinksAddon);
		instance.open(element);
		term.current = instance;
		fit.current = fitAddon;
		search.current = searchAddon;

		const linkProvider = instance.registerLinkProvider({
			provideLinks(bufferLineNumber, callback) {
				const line = instance.buffer.active.getLine(bufferLineNumber - 1)?.translateToString(true);
				if (!line) {
					callback(undefined);
					return;
				}
				const links: {
					range: { start: { x: number; y: number }; end: { x: number; y: number } };
					text: string;
					activate: () => void;
				}[] = [];
				FILE_LINK_RE.lastIndex = 0;
				for (const match of line.matchAll(FILE_LINK_RE)) {
					const text = match[1];
					if (!text || match.index === undefined) continue;
					const startX = match.index + 1;
					const endX = startX + text.length - 1;
					links.push({
						range: {
							start: { x: startX, y: bufferLineNumber },
							end: { x: endX, y: bufferLineNumber },
						},
						text,
						activate() {
							useSidePanel.getState().openFile(cwd, { target: text, cwd });
						},
					});
				}
				callback(links.length ? links : undefined);
			},
		});

		// macOS uses ⌘ for these; elsewhere plain Ctrl+K / Ctrl+F belong to the shell (readline, vim), so require Shift.
		// Returning false only stops xterm from encoding the key, so handled keys also preventDefault (⌘F, Ctrl+Shift+C).
		instance.attachCustomKeyEventHandler((e) => {
			if (e.type !== "keydown" || e.altKey) return true;
			const key = e.key.toLowerCase();
			const mod = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && e.shiftKey && !e.metaKey;
			// Ctrl+C with a selection copies (as in Windows Terminal); without one it still sends SIGINT.
			if (key === "c" && instance.hasSelection() && (mod || (!mac && e.ctrlKey && !e.metaKey))) {
				e.preventDefault();
				void navigator.clipboard.writeText(instance.getSelection());
				return false;
			}
			if (!mod) return true;
			// Let the browser fire its paste event: xterm handles it with bracketed paste, so a multi-line paste
			// is not executed line by line.
			if (key === "v") return false;
			if (key === "k") {
				e.preventDefault();
				instance.clear();
				return false;
			}
			if (key === "f") {
				e.preventDefault();
				onOpenSearchRef.current();
				return false;
			}
			return true;
		});

		const titleSub = instance.onTitleChange((title) => {
			onTitleChangeRef.current(title.trim());
		});
		const input = instance.onData((data) => {
			if (!runningRef.current) return;
			void getClient()
				.request("terminal.write", { terminalId: info.terminalId, data })
				.catch(() => {
					// The terminal exited or the connection dropped; the exit event or reconnect updates the view.
				});
		});
		const select = instance.onSelectionChange(() => setSelection(instance.getSelection()));
		const themeObserver = new MutationObserver(() => {
			instance.options.theme = readTheme();
		});
		themeObserver.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["class", "style", "data-scheme"],
		});
		return () => {
			input.dispose();
			select.dispose();
			titleSub.dispose();
			linkProvider.dispose();
			themeObserver.disconnect();
			instance.dispose();
			term.current = undefined;
			fit.current = undefined;
			search.current = undefined;
		};
	}, [cwd, info.terminalId]);

	// Attach (again after every reconnect) and follow the output by seq.
	useEffect(() => {
		if (!connected) return;
		const client = getClient();
		let seq: number | undefined;
		let live = true;
		let attaching: Promise<void> | undefined;

		const attach = () => {
			attaching ??= client
				.request("terminal.attach", { terminalId: info.terminalId, sinceSeq: seq })
				.then((result) => {
					if (!live) return;
					if (result.reset) term.current?.reset();
					if (result.data) term.current?.write(result.data);
					seq = result.seq;
				})
				.catch((e) => {
					if (live) term.current?.write(`\r\n\x1b[31m${errorText(e)}\x1b[0m\r\n`);
				})
				.finally(() => {
					attaching = undefined;
				});
			return attaching;
		};

		const unsubscribe = client.onTerminalEvent((event) => {
			if (event.terminalId !== info.terminalId || !live) return;
			if (event.type !== "output") return;
			if (seq === undefined || attaching) return; // The attach result covers it.
			const start = event.seq - event.data.length;
			if (event.seq <= seq) return;
			if (start > seq) {
				void attach(); // Missed output: catch up from what we have.
				return;
			}
			term.current?.write(event.data.slice(seq - start));
			seq = event.seq;
		});
		void attach();
		return () => {
			live = false;
			unsubscribe();
			void client.request("terminal.detach", { terminalId: info.terminalId }).catch(() => {});
		};
	}, [connected, info.terminalId]);

	// Fit to the panel and tell the backend the size.
	useEffect(() => {
		const element = host.current;
		if (!element || hidden) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let last = "";
		const resize = () => {
			const instance = term.current;
			if (!instance || element.clientWidth === 0) return;
			fit.current?.fit();
			const size = `${instance.cols}x${instance.rows}`;
			if (size === last || !runningRef.current) return;
			last = size;
			clearTimeout(timer);
			timer = setTimeout(() => {
				void getClient()
					.request("terminal.resize", { terminalId: info.terminalId, cols: instance.cols, rows: instance.rows })
					.catch(() => {});
			}, 100);
		};
		const observer = new ResizeObserver(resize);
		observer.observe(element);
		resize();
		term.current?.focus();
		return () => {
			observer.disconnect();
			clearTimeout(timer);
		};
	}, [hidden, info.terminalId]);

	useEffect(() => {
		if (searchOpen && !hidden) {
			requestAnimationFrame(() => searchInput.current?.focus());
		}
	}, [searchOpen, hidden]);

	useEffect(() => {
		if (!searchOpen || !searchQuery) {
			search.current?.clearDecorations();
			return;
		}
		search.current?.findNext(searchQuery, { caseSensitive, regex: useRegex, incremental: true });
	}, [searchOpen, searchQuery, caseSensitive, useRegex]);

	const sendSelection = () => {
		const text = selection.replace(/\s+$/, "");
		if (!text) return;
		insertIntoComposer(`\n\`\`\`text\n${text}\n\`\`\`\n`);
		term.current?.clearSelection();
	};

	const sendRecentOutput = () => {
		const buf = term.current?.buffer.active;
		if (!buf) return;
		const lines: string[] = [];
		for (let i = buf.length - 1; i >= 0 && lines.length < 50; i--) {
			const text = buf.getLine(i)?.translateToString(true) ?? "";
			if (lines.length === 0 && !text.trim()) continue;
			lines.push(text);
		}
		const out = lines.reverse().join("\n").replace(/\s+$/, "");
		if (out) insertIntoComposer(`\n\`\`\`text\n${out}\n\`\`\`\n`);
	};

	// xterm's paste() applies bracketed paste and newline normalisation, then sends the text through onData,
	// so a multi-line paste is not executed line by line.
	const pasteFromClipboard = () => {
		if (!runningRef.current) return;
		void navigator.clipboard.readText().then((text) => {
			if (text) term.current?.paste(text);
		});
	};
	return (
		<div className={cn("relative flex min-h-0 flex-1 flex-col", hidden && "hidden")}>
			{(info.status === "exited" || info.restored) && (
				<div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1 text-xs text-muted-foreground">
					<span>
						{info.restored
							? t("terminal.restored")
							: t("terminal.exitedWith", { code: info.exitCode === undefined ? "?" : String(info.exitCode) })}
					</span>
					<Button variant="ghost" size="xs" className="h-5 gap-1 px-1.5 text-xs" onClick={onRestart}>
						<RotateCw className="size-3" />
						{t("terminal.restart")}
					</Button>
				</div>
			)}
			{searchOpen && (
				<div className="flex shrink-0 items-center gap-1 border-b bg-muted/40 px-2 py-1">
					<Input
						ref={searchInput}
						value={searchQuery}
						onChange={(e) => setSearchQuery(e.target.value)}
						placeholder={t("terminal.searchPlaceholder")}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !e.nativeEvent.isComposing) {
								e.preventDefault();
								if (e.shiftKey) search.current?.findPrevious(searchQuery, { caseSensitive, regex: useRegex });
								else search.current?.findNext(searchQuery, { caseSensitive, regex: useRegex });
							} else if (e.key === "Escape") {
								e.preventDefault();
								onCloseSearch();
								term.current?.focus();
							}
						}}
						className="h-6 min-w-0 flex-1 px-2 text-xs"
					/>
					<Button
						variant={caseSensitive ? "secondary" : "ghost"}
						size="icon-xs"
						className="h-6 w-6 font-mono text-[11px]"
						title={t("terminal.searchCase")}
						aria-pressed={caseSensitive}
						onClick={() => setCaseSensitive((v) => !v)}
					>
						Aa
					</Button>
					<Button
						variant={useRegex ? "secondary" : "ghost"}
						size="icon-xs"
						className="h-6 w-6 font-mono text-[11px]"
						title={t("terminal.searchRegex")}
						aria-pressed={useRegex}
						onClick={() => setUseRegex((v) => !v)}
					>
						.*
					</Button>
					<Button
						variant="ghost"
						size="icon-xs"
						className="h-6 w-6"
						title={t("terminal.searchPrev")}
						onClick={() => search.current?.findPrevious(searchQuery, { caseSensitive, regex: useRegex })}
					>
						<ArrowUp className="size-3.5" />
					</Button>
					<Button
						variant="ghost"
						size="icon-xs"
						className="h-6 w-6"
						title={t("terminal.searchNext")}
						onClick={() => search.current?.findNext(searchQuery, { caseSensitive, regex: useRegex })}
					>
						<ArrowDown className="size-3.5" />
					</Button>
					<Button
						variant="ghost"
						size="icon-xs"
						className="h-6 w-6"
						onClick={() => {
							onCloseSearch();
							term.current?.focus();
						}}
					>
						<X className="size-3.5" />
					</Button>
				</div>
			)}
			<ContextMenu>
				<ContextMenuTrigger asChild>
					<div ref={host} className="min-h-0 flex-1 overflow-hidden py-1 pl-2" />
				</ContextMenuTrigger>
				<ContextMenuContent>
					<ContextMenuItem
						disabled={!selection}
						onSelect={() => {
							if (selection) void navigator.clipboard.writeText(selection);
						}}
					>
						{t("terminal.copy")}
					</ContextMenuItem>
					<ContextMenuItem disabled={!running} onSelect={pasteFromClipboard}>
						{t("terminal.paste")}
					</ContextMenuItem>
					<ContextMenuItem onSelect={() => term.current?.selectAll()}>{t("terminal.selectAll")}</ContextMenuItem>
					<ContextMenuItem onSelect={() => term.current?.clear()}>{t("terminal.clear")}</ContextMenuItem>
					<ContextMenuSeparator />
					<ContextMenuItem disabled={!selection.trim()} onSelect={sendSelection}>
						{t("terminal.sendSelection")}
					</ContextMenuItem>
					<ContextMenuItem onSelect={sendRecentOutput}>{t("terminal.sendRecentOutput")}</ContextMenuItem>
				</ContextMenuContent>
			</ContextMenu>
			{selection.trim() && (
				<Button
					variant="secondary"
					size="xs"
					className="absolute right-3 bottom-3 shadow-sm"
					onMouseDown={(e) => e.preventDefault()}
					onClick={sendSelection}
				>
					<MessageSquarePlus />
					{t("terminal.sendSelection")}
				</Button>
			)}
		</div>
	);
}
