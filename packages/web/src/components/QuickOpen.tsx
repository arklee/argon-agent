import type { FoundFile } from "@argon/shared";
import { Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FileIcon } from "@/components/FileIcon";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { shortcutLabels } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { getClient, useApp } from "@/stores/app";
import { useQuickOpenRequest } from "@/stores/quick-open";
import { useSidePanel } from "@/stores/side-panel";

/** Quick Open (decisions D43): fuzzy file search under the session's cwd, scored by the backend. */
export const useQuickOpen = useQuickOpenRequest;

export function useCanQuickOpen() {
	return useApp((s) => s.connection?.status === "connected" && s.connection.capabilities.includes("fs.findFiles"));
}

/** `foo.ts:12`, `foo.ts:12:3`, `foo.ts#L12` → query `foo.ts` plus the anchor to append when opening. */
export function splitAnchor(input: string): { query: string; anchor: string } {
	const match = /^(.*?)(?::(\d+)(?::(\d+))?|#L(\d+))\s*$/.exec(input.trim());
	if (!match?.[1]) return { query: input.trim(), anchor: "" };
	const line = match[2] ?? match[4];
	return { query: match[1], anchor: `:${line}${match[3] ? `:${match[3]}` : ""}` };
}

function basename(path: string) {
	return path.split(/[\\/]/).pop() ?? path;
}

function Highlighted({ text, matches }: { text: string; matches: number[] }) {
	if (matches.length === 0) return <>{text}</>;
	const set = new Set(matches);
	const parts: { text: string; hit: boolean }[] = [];
	for (let i = 0; i < text.length; i++) {
		const hit = set.has(i);
		const last = parts[parts.length - 1];
		if (last && last.hit === hit) last.text += text[i];
		else parts.push({ text: text[i]!, hit });
	}
	return (
		<>
			{parts.map((part, i) =>
				part.hit ? (
					// biome-ignore lint/suspicious/noArrayIndexKey: static split of one string
					<mark key={i} className="bg-transparent font-semibold text-primary">
						{part.text}
					</mark>
				) : (
					// biome-ignore lint/suspicious/noArrayIndexKey: static split of one string
					<span key={i}>{part.text}</span>
				),
			)}
		</>
	);
}

interface Row {
	key: string;
	path: string;
	name: string;
	dir: string;
	nameMatches: number[];
	dirMatches: number[];
}

export function QuickOpenButton() {
	const { t } = useTranslation();
	const can = useCanQuickOpen();
	const setOpen = useQuickOpen((s) => s.setOpen);
	if (!can) return null;
	const label = t("quickOpen.open", { shortcut: shortcutLabels.quickOpen });
	return (
		<Button variant="ghost" size="icon-xs" aria-label={label} title={label} onClick={() => setOpen(true)}>
			<Search />
		</Button>
	);
}

export function QuickOpen({ cwd }: { cwd: string }) {
	const { t } = useTranslation();
	const open = useQuickOpen((s) => s.open);
	const setOpen = useQuickOpen((s) => s.setOpen);
	const can = useCanQuickOpen();
	const [input, setInput] = useState("");
	const [results, setResults] = useState<FoundFile[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string>();
	const [selected, setSelected] = useState(0);
	const list = useRef<HTMLDivElement>(null);
	const openTabs = useSidePanel((s) => s.byCwd[cwd]?.files);

	const { query, anchor } = splitAnchor(input);

	useEffect(() => {
		if (!open) {
			setInput("");
			setResults([]);
			setError(undefined);
		}
	}, [open]);

	useEffect(() => {
		if (!open || !query) {
			setResults([]);
			setLoading(false);
			return;
		}
		let cancelled = false;
		setLoading(true);
		const timer = setTimeout(() => {
			getClient()
				.request("fs.findFiles", { root: cwd, query, limit: 50 })
				.then((res) => {
					if (cancelled) return;
					setResults(res.files);
					setError(undefined);
				})
				.catch((err: unknown) => {
					if (!cancelled) setError(err instanceof Error ? err.message : String(err));
				})
				.finally(() => {
					if (!cancelled) setLoading(false);
				});
		}, 80);
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [open, query, cwd]);

	const rows = useMemo<Row[]>(() => {
		if (query) {
			return results.map((f) => {
				const cut = f.relative.lastIndexOf("/");
				return {
					key: f.path,
					path: f.path,
					name: f.name,
					dir: cut < 0 ? "" : f.relative.slice(0, cut),
					nameMatches: f.nameMatches,
					dirMatches: f.dirMatches,
				};
			});
		}
		// Empty query: the files already open in the side panel, most recent tab last → first.
		const seen = new Set<string>();
		const recent: Row[] = [];
		for (const file of [...(openTabs ?? [])].reverse()) {
			const path = file.resolved ?? file.target;
			if (seen.has(path)) continue;
			seen.add(path);
			const name = basename(path);
			const prefix = cwd.endsWith("/") ? cwd : `${cwd}/`;
			const rel = path.startsWith(prefix) ? path.slice(prefix.length) : path;
			const cut = rel.length - name.length - 1;
			recent.push({
				key: path,
				path,
				name,
				dir: cut > 0 ? rel.slice(0, cut) : "",
				nameMatches: [],
				dirMatches: [],
			});
		}
		return recent;
	}, [query, results, openTabs, cwd]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reset the selection whenever the list changes
	useEffect(() => setSelected(0), [rows]);

	useEffect(() => {
		list.current?.querySelector(`[data-index="${selected}"]`)?.scrollIntoView({ block: "nearest" });
	}, [selected]);

	function choose(row: Row | undefined) {
		if (!row) return;
		setOpen(false);
		useSidePanel.getState().openFile(cwd, { target: `${row.path}${anchor}`, cwd });
	}

	if (!can) return null;

	return (
		<Dialog open={open} onOpenChange={setOpen}>
			<DialogContent
				showCloseButton={false}
				aria-describedby={undefined}
				className="top-[15%] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-xl"
			>
				<DialogTitle className="sr-only">{t("quickOpen.title")}</DialogTitle>
				<div className="flex items-center gap-2 border-b px-3">
					<Search className="size-4 shrink-0 text-muted-foreground" />
					<input
						autoFocus
						value={input}
						onChange={(e) => setInput(e.target.value)}
						onKeyDown={(e) => {
							if (e.nativeEvent.isComposing) return;
							if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
								e.preventDefault();
								setSelected((i) => Math.min(i + 1, rows.length - 1));
							} else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
								e.preventDefault();
								setSelected((i) => Math.max(i - 1, 0));
							} else if (e.key === "Enter") {
								e.preventDefault();
								choose(rows[selected]);
							}
						}}
						placeholder={t("quickOpen.placeholder")}
						role="combobox"
						aria-expanded
						aria-controls="quick-open-list"
						aria-activedescendant={rows[selected] ? `quick-open-${selected}` : undefined}
						className="h-11 min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
					/>
				</div>
				<div ref={list} id="quick-open-list" role="listbox" className="max-h-[min(24rem,60vh)] overflow-y-auto p-1">
					{!query && rows.length > 0 && (
						<div className="px-2 pt-1 pb-1 text-muted-foreground text-xs">{t("quickOpen.recent")}</div>
					)}
					{rows.map((row, i) => (
						<div
							key={row.key}
							id={`quick-open-${i}`}
							data-index={i}
							role="option"
							aria-selected={i === selected}
							tabIndex={-1}
							onMouseMove={() => setSelected(i)}
							onMouseDown={(e) => e.preventDefault()}
							onClick={() => choose(row)}
							onKeyDown={() => {}}
							className={cn(
								"flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5",
								i === selected && "bg-accent text-accent-foreground",
							)}
						>
							<FileIcon name={row.name} className="size-4 shrink-0" />
							<span className="shrink-0 truncate">
								<Highlighted text={row.name} matches={row.nameMatches} />
							</span>
							{row.dir && (
								<span className="min-w-0 truncate text-muted-foreground text-xs" title={row.dir}>
									<Highlighted text={row.dir} matches={row.dirMatches} />
								</span>
							)}
						</div>
					))}
					{query && !loading && rows.length === 0 && (
						<div className="px-2 py-6 text-center text-muted-foreground text-sm">
							{error ? t("quickOpen.error", { error }) : t("quickOpen.empty")}
						</div>
					)}
					{!query && rows.length === 0 && (
						<div className="px-2 py-6 text-center text-muted-foreground text-sm">{t("quickOpen.hint")}</div>
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}
