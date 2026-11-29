import type { Capability } from "@argon/shared";
import type { ParseKeys } from "i18next";
import {
	Bot,
	FileText,
	GitBranch,
	Loader2,
	type LucideIcon,
	PanelRight,
	PanelRightClose,
	SquareTerminal,
} from "lucide-react";
import { type ComponentType, type CSSProperties, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FilesTab } from "@/components/FilePanel";
import { GitTab } from "@/components/GitTab";
import { ResizeHandle } from "@/components/ResizeHandle";
import { SubagentsTab, useSessionSubagentsSummary } from "@/components/SubagentsPanel";
import { TerminalTab } from "@/components/TerminalTab";
import { Button } from "@/components/ui/button";
import { shortcutLabels } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";
import {
	SIDE_PANEL_CHAT_MIN_WIDTH,
	SIDE_PANEL_MIN_WIDTH,
	type SidePanelTabId,
	useSidePanel,
} from "@/stores/side-panel";

/** What a tab may check to decide whether it is shown. */
export interface SidePanelEnv {
	capabilities: readonly string[];
	hasCapability(name: Capability): boolean;
}

/** One tab of the side panel (decisions D26). `title` is an i18n key. */
interface SidePanelTab {
	id: SidePanelTabId;
	icon: LucideIcon;
	title: ParseKeys;
	available(env: SidePanelEnv): boolean;
	component: ComponentType<{ cwd: string }>;
}

const sidePanelTabs: readonly SidePanelTab[] = [
	{ id: "files", icon: FileText, title: "sidePanel.files", available: () => true, component: FilesTab },
	{
		id: "git",
		icon: GitBranch,
		title: "sidePanel.git",
		available: (env) => env.hasCapability("git"),
		component: GitTab,
	},
	{
		id: "terminal",
		icon: SquareTerminal,
		title: "sidePanel.terminal",
		available: (env) => env.hasCapability("terminal"),
		component: TerminalTab,
	},
	{
		id: "subagents",
		icon: Bot,
		title: "sidePanel.subagents",
		available: (env) => env.hasCapability("subagents"),
		component: SubagentsTab,
	},
];

function useEnv(): SidePanelEnv {
	const connection = useApp((s) => s.connection);
	const capabilities = connection?.status === "connected" ? connection.capabilities : [];
	return { capabilities, hasCapability: (name) => capabilities.includes(name) };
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
	const env = useEnv();
	const subagentSummary = useSessionSubagentsSummary();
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

	const tabs = sidePanelTabs.filter((tab) => tab.available(env));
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
					<div className="flex h-10 shrink-0 items-center gap-1 overflow-x-auto border-b px-1.5" role="tablist">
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
									className={cn(
										"flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-sm text-muted-foreground hover:bg-muted hover:text-foreground",
										selected && "bg-muted font-medium text-foreground",
									)}
								>
									<Icon className="size-4" />
									{t(x.title)}
									{x.id === "subagents" && subagentSummary.totalCount > 0 && (
										<span className="ml-0.5 inline-flex items-center gap-1 rounded-full bg-background/80 px-1.5 py-0.25 text-[11px] tabular-nums text-muted-foreground">
											{subagentSummary.activeCount > 0 && <Loader2 className="size-2.5 animate-spin text-primary" />}
											{subagentSummary.activeCount > 0
												? `${subagentSummary.activeCount}/${subagentSummary.totalCount}`
												: subagentSummary.totalCount}
										</span>
									)}
								</button>
							);
						})}
						<div className="flex-1" />
						<Button
							variant="ghost"
							size="icon-xs"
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
				</div>
			</aside>
		</>
	);
}
