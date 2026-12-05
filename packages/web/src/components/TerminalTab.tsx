import type { TerminalInfo } from "@argon/shared";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { Bot, MessageSquarePlus, Plus, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { insertIntoComposer } from "@/lib/composer-insert";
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
	const active = useSidePanel((s) => cwdPanel(s, cwd).terminal);
	const setActiveTerminal = useSidePanel((s) => s.setActiveTerminal);
	const [terminals, setTerminals] = useState<TerminalInfo[]>();
	const [error, setError] = useState<string>();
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
						const title = x.title || t("terminal.untitled", { index: i + 1 });
						return (
							<div
								key={x.terminalId}
								className={cn(
									"group flex max-w-48 shrink-0 items-center border-r text-sm text-muted-foreground hover:text-foreground",
									selected && "bg-muted/60 text-foreground",
									x.status === "exited" && "italic",
								)}
							>
								<button
									type="button"
									role="tab"
									aria-selected={selected}
									title={x.status === "exited" ? `${title} (${t("terminal.exited")})` : title}
									onClick={() => setActiveTerminal(cwd, x.terminalId)}
									onAuxClick={(e) => {
										if (e.button === 1) void close(x.terminalId);
									}}
									className="flex h-full min-w-0 items-center gap-1.5 pr-1 pl-3"
								>
									{x.owner === "agent" && <Bot className="size-3.5 shrink-0 text-primary" />}
									<span className="truncate">{title}</span>
									{x.busy && <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-primary" />}
								</button>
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
				terminals.map((x) => <TerminalView key={x.terminalId} info={x} hidden={x.terminalId !== shown?.terminalId} />)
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

/** One terminal's screen: an xterm.js view kept in step with the backend by `seq`. */
function TerminalView({ info, hidden }: { info: TerminalInfo; hidden: boolean }) {
	const { t } = useTranslation();
	const connected = useApp((s) => s.connection?.status === "connected");
	const host = useRef<HTMLDivElement>(null);
	const term = useRef<Terminal>(undefined);
	const fit = useRef<FitAddon>(undefined);
	const [selection, setSelection] = useState("");
	const running = info.status === "running";
	const runningRef = useRef(running);
	runningRef.current = running;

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
		instance.loadAddon(fitAddon);
		instance.open(element);
		term.current = instance;
		fit.current = fitAddon;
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
			themeObserver.disconnect();
			instance.dispose();
			term.current = undefined;
			fit.current = undefined;
		};
	}, [info.terminalId]);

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

	const sendSelection = () => {
		const text = selection.replace(/\s+$/, "");
		if (!text) return;
		insertIntoComposer(`\n\`\`\`text\n${text}\n\`\`\`\n`);
		term.current?.clearSelection();
	};

	return (
		<div className={cn("relative flex min-h-0 flex-1 flex-col", hidden && "hidden")}>
			{(info.status === "exited" || info.restored) && (
				<div className="shrink-0 border-b px-3 py-1 text-xs text-muted-foreground">
					{info.restored
						? t("terminal.restored")
						: t("terminal.exitedWith", { code: info.exitCode === undefined ? "?" : String(info.exitCode) })}
				</div>
			)}
			<div ref={host} className="min-h-0 flex-1 overflow-hidden py-1 pl-2" />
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
