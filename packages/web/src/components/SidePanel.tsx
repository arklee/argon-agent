import { PanelRight, PanelRightClose } from "lucide-react";
import { type CSSProperties, type RefObject, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ResizeHandle } from "@/components/ResizeHandle";
import { ReviewCommentsTray } from "@/components/ReviewComments";
import { Button } from "@/components/ui/button";
import { shortcutLabels } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { useSlot } from "@/slots/hooks";
import { SIDE_PANEL_CHAT_MIN_WIDTH, SIDE_PANEL_MIN_WIDTH, useSidePanel } from "@/stores/side-panel";

/**
 * Whether the tab bar shows icons only (the selected tab keeps its label). Switches when the labelled tabs no
 * longer fit, and back once the bar is as wide as they needed.
 */
function useCompactTabs(list: RefObject<HTMLDivElement | null>, count: number): boolean {
	const [compact, setCompact] = useState(false);
	const needed = useRef(0);
	// biome-ignore lint/correctness/useExhaustiveDependencies: Re-measure when tabs come or go.
	useEffect(() => {
		const element = list.current;
		if (!element) return;
		setCompact(false);
		needed.current = 0;
		const measure = () => {
			setCompact((current) => {
				if (!current) {
					if (element.scrollWidth <= element.clientWidth) return false;
					needed.current = element.scrollWidth;
					return true;
				}
				return element.clientWidth < needed.current;
			});
		};
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => observer.disconnect();
	}, [list, count]);
	return compact;
}

/** Header button that shows or hides the side panel. */
export function SidePanelToggle() {
	const { t } = useTranslation();
	const open = useSidePanel((s) => s.open);
	const toggle = useSidePanel((s) => s.toggle);
	const label = t(open ? "sidePanel.hide" : "sidePanel.show", { shortcut: shortcutLabels.toggleSidePanel });
	return (
		<Button variant="ghost" size="icon-xs" aria-label={label} title={label} aria-pressed={open} onClick={toggle}>
			<PanelRight />
		</Button>
	);
}

/** The right side panel for the session at `cwd`: a tab bar over the active tab's content. */
export function SidePanel({ cwd }: { cwd: string }) {
	const { t } = useTranslation();
	const tabs = useSlot("sidePanel.tab");
	const tabList = useRef<HTMLDivElement>(null);
	const compact = useCompactTabs(tabList, tabs.length);
	const open = useSidePanel((s) => s.open);
	const active = useSidePanel((s) => s.tab);
	const width = useSidePanel((s) => s.width);
	const setWidth = useSidePanel((s) => s.setWidth);
	const show = useSidePanel((s) => s.show);
	const setOpen = useSidePanel((s) => s.setOpen);
	const panel = useRef<HTMLElement>(null);
	const [resizing, setResizing] = useState(false);
	const [mounted, setMounted] = useState(open);
	useEffect(() => {
		if (open) {
			setMounted(true);
			return;
		}
		const timer = window.setTimeout(() => setMounted(false), 200);
		return () => window.clearTimeout(timer);
	}, [open]);

	const tab = tabs.find((x) => x.id === active) ?? tabs[0];
	if (!tab) return null;
	const Content = tab.component;
	const hideLabel = t("sidePanel.hide", { shortcut: shortcutLabels.toggleSidePanel });

	return (
		<>
			<div className="contents @max-[42.5rem]/panels:hidden">
				<ResizeHandle
					label={t("sidePanel.resize")}
					disabled={!open}
					onResizingChange={setResizing}
					width={width ?? 0}
					min={SIDE_PANEL_MIN_WIDTH}
					direction={-1}
					measure={() => panel.current?.getBoundingClientRect().width ?? 0}
					onReset={() => setWidth(undefined)}
					onResize={(next) => {
						const room =
							(panel.current?.parentElement?.clientWidth ?? Number.POSITIVE_INFINITY) - SIDE_PANEL_CHAT_MIN_WIDTH;
						setWidth(Math.round(Math.max(SIDE_PANEL_MIN_WIDTH, Math.min(room, next))));
					}}
				/>
			</div>
			<aside
				ref={panel}
				aria-label={t("sidePanel.label")}
				inert={!open}
				aria-hidden={!open}
				data-open={open}
				style={{ "--side-panel-width": width === undefined ? "min(44rem, 50cqw)" : `${width}px` } as CSSProperties}
				className={cn(
					"sliding-side-panel shrink-0 overflow-hidden @max-[42.5rem]/panels:absolute @max-[42.5rem]/panels:inset-y-0 @max-[42.5rem]/panels:right-0 @max-[42.5rem]/panels:z-10",
					!resizing && "transition-[width] duration-200 ease-out motion-reduce:transition-none",
				)}
				onKeyDown={(e) => {
					if (e.key === "Escape" && !e.nativeEvent.isComposing) setOpen(false);
				}}
			>
				<div className="sliding-side-panel-content flex h-full flex-col border-l bg-background">
					<div className="window-side-panel-header flex h-12 shrink-0 items-center gap-1 border-b px-2">
						<div ref={tabList} className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto" role="tablist">
							{tabs.map((x) => {
								const Icon = x.icon;
								const selected = x.id === tab.id;
								return (
									<button
										key={x.id}
										type="button"
										role="tab"
										aria-selected={selected}
										onClick={() => show(x.id)}
										title={compact ? x.title(t) : undefined}
										aria-label={compact ? x.title(t) : undefined}
										className={cn(
											"flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground",
											selected && "bg-muted font-medium text-foreground",
										)}
									>
										<Icon className="size-4" />
										{(!compact || selected) && x.title(t)}
										{x.badge && <x.badge />}
									</button>
								);
							})}
						</div>
						<Button
							variant="ghost"
							size="icon-xs"
							className="hidden shrink-0 @max-[42.5rem]/panels:inline-flex"
							aria-label={hideLabel}
							title={hideLabel}
							onClick={() => setOpen(false)}
						>
							<PanelRightClose />
						</Button>
					</div>
					<div role="tabpanel" className="flex min-h-0 flex-1 flex-col">
						{(open || mounted) && <Content key={cwd} cwd={cwd} />}
					</div>
					<ReviewCommentsTray cwd={cwd} />
				</div>
			</aside>
		</>
	);
}
