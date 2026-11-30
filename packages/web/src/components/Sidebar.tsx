import type { SessionSummary } from "@argon/shared";
import { Archive, FolderOpen, FolderPlus, PanelLeft, Pin, Plus, Settings, SquarePen } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Collapse } from "@/components/Collapse";
import { EnvironmentSwitcher } from "@/components/EnvironmentSwitcher";
import { ResizeHandle } from "@/components/ResizeHandle";
import { SessionContextMenu, SessionNameInput, useSessionActions } from "@/components/SessionMenu";
import { Button } from "@/components/ui/button";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { projectName, relativeTime, sessionTitle } from "@/lib/format";
import { collapsedSessions, groupByProject, pinnedSessions, visibleProjects } from "@/lib/session-order";
import { shortcutLabels } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import { useApp } from "@/stores/app";
import { openSettings } from "@/stores/settings";
import { SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MIN_WIDTH, useSidebar } from "@/stores/sidebar";

/** Dragging the edge this far below the minimum width hides the sidebar. */
const COLLAPSE_DRAG_THRESHOLD = SIDEBAR_MIN_WIDTH - 80;

/** Shows and hides the sidebar. Fixed in the top-left corner (after the macOS traffic lights). */
export function SidebarToggle() {
	const { t } = useTranslation();
	const collapsed = useSidebar((s) => s.collapsed);
	const toggle = useSidebar((s) => s.toggle);
	useEffect(() => {
		document.documentElement.toggleAttribute("data-sidebar-collapsed", collapsed);
	}, [collapsed]);
	const label = t(collapsed ? "sidebar.expand" : "sidebar.collapse", { shortcut: shortcutLabels.toggleSidebar });
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					variant="ghost"
					size="icon-sm"
					className="sidebar-toggle text-muted-foreground hover:text-foreground"
					aria-label={label}
					aria-expanded={!collapsed}
					onClick={toggle}
				>
					<PanelLeft />
				</Button>
			</TooltipTrigger>
			<TooltipContent side="bottom">{label}</TooltipContent>
		</Tooltip>
	);
}

/** The sidebar's right edge: drag to resize (far enough left hides it), double-click for the default width. */
function SidebarResizeHandle() {
	const { t } = useTranslation();
	const width = useSidebar((s) => s.width);
	const collapsed = useSidebar((s) => s.collapsed);
	const { setWidth, setCollapsed, setResizing } = useSidebar.getState();
	// The width when the drag started, restored when the drag hides the sidebar.
	const before = useRef(width);
	return (
		<ResizeHandle
			label={t("sidebar.resize")}
			width={width}
			min={SIDEBAR_MIN_WIDTH}
			direction={1}
			disabled={collapsed}
			onResizingChange={(resizing) => {
				if (resizing) before.current = useSidebar.getState().width;
				setResizing(resizing);
			}}
			onReset={() => setWidth(SIDEBAR_DEFAULT_WIDTH)}
			onResize={(next) => {
				if (next < COLLAPSE_DRAG_THRESHOLD) {
					if (!useSidebar.getState().collapsed) {
						setWidth(before.current);
						setCollapsed(true);
					}
					return;
				}
				if (useSidebar.getState().collapsed) setCollapsed(false);
				setWidth(next);
			}}
		/>
	);
}

/** Sessions a project shows before "Show more". */
const COLLAPSED_SESSIONS = 5;

function SessionRow({ session, project }: { session: SessionSummary; project?: string }) {
	const { t } = useTranslation();
	const [editing, setEditing] = useState(false);
	const activeSessionId = useApp((s) => s.activeSessionId);
	const openSession = useApp((s) => s.openSession);
	const { actions, onCloseAutoFocus, deleteDialog } = useSessionActions(session, () => setEditing(true));
	const title = sessionTitle(session);
	const archiveLabel = t("sessionMenu.archive");

	return (
		<li className="group/row relative">
			{editing ? (
				<SessionNameInput session={session} close={() => setEditing(false)} />
			) : (
				<SessionContextMenu actions={actions} onCloseAutoFocus={onCloseAutoFocus}>
					<button
						type="button"
						onClick={() => void openSession(session)}
						title={[title, project && session.cwd, relativeTime(session.modifiedAt)].filter(Boolean).join("\n")}
						className={cn(
							"flex w-full min-w-0 items-center gap-2 rounded-md py-1.5 pr-9 text-left text-sm text-sidebar-foreground/80 hover:bg-sidebar-accent/60 data-[state=open]:bg-sidebar-accent/60",
							// Rows under a project line up with its name, past the folder icon.
							project ? "pl-2" : "pl-7.5",
							session.sessionId === activeSessionId &&
								"bg-sidebar-accent text-sidebar-foreground hover:bg-sidebar-accent",
						)}
					>
						<span className="min-w-0 flex-1 truncate">{title}</span>
						{project && (
							<span className="max-w-24 shrink-0 truncate text-xs font-normal text-muted-foreground">{project}</span>
						)}
						<span
							className={cn(
								"flex min-w-6 shrink-0 justify-end",
								session.sessionPath && "group-hover/row:invisible group-focus-within/row:invisible",
							)}
						>
							{session.running && <span className="size-2 animate-pulse rounded-full bg-emerald-500" />}
						</span>
					</button>
				</SessionContextMenu>
			)}
			{!editing && session.sessionPath && (
				<Button
					variant="ghost"
					size="icon"
					aria-label={`${archiveLabel}: ${title}`}
					title={archiveLabel}
					onClick={() => void useApp.getState().setArchived(session, true)}
					className="absolute top-1/2 right-1 -translate-y-1/2 text-muted-foreground opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100"
				>
					<Archive />
				</Button>
			)}
			{deleteDialog}
		</li>
	);
}

export function Sidebar() {
	const { t } = useTranslation();
	const sessions = useApp((s) => s.sessions);
	const environment = useApp((s) => s.environment);
	const setAddProjectOpen = useApp((s) => s.setAddProjectOpen);
	const newSession = useApp((s) => s.newSession);
	const projects = useApp((s) => s.projects);
	const search = useApp((s) => s.search);
	const showHidden = useApp((s) => s.showHidden);
	const updateProject = useApp((s) => s.updateProject);
	const connection = useApp((s) => s.connection);
	const canAlias = connection?.status === "connected" && connection.capabilities.includes("projects.alias");
	const [editingCwd, setEditingCwd] = useState<string | null>(null);
	const [aliasInput, setAliasInput] = useState("");
	const pendingRename = useRef<string | null>(null);
	// Archived sessions are not listed here; they live in Settings → Archived sessions.
	const all = useMemo(() => groupByProject(sessions, projects, search), [sessions, projects, search]);
	const groups = visibleProjects(all, showHidden);
	const hidden = all.filter((g) => g.hidden).length;
	const aliases = useMemo(() => new Map(projects.map(({ cwd, alias }) => [cwd, alias])), [projects]);
	const pinned = useMemo(() => pinnedSessions(sessions, search, aliases), [sessions, search, aliases]);
	const activeSessionId = useApp((s) => s.activeSessionId);
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
	const toggleExpanded = (cwd: string) =>
		setExpanded((current) => {
			const next = new Set(current);
			if (!next.delete(cwd)) next.add(cwd);
			return next;
		});

	const collapsed = useSidebar((s) => s.collapsed);
	const width = useSidebar((s) => s.width);
	const resizing = useSidebar((s) => s.resizing);

	return (
		<>
			<aside
				inert={collapsed}
				style={{ width: collapsed ? 0 : width }}
				className={cn(
					"window-sidebar shrink-0 overflow-hidden bg-sidebar text-sidebar-foreground",
					!resizing && "transition-[width] duration-200 ease-out motion-reduce:transition-none",
				)}
			>
				{/* Keeps its width while the sidebar slides shut, so the content does not reflow. */}
				<div style={{ width }} className="flex h-full flex-col">
					<div className="window-sidebar-header flex h-12 shrink-0 items-center justify-end px-3">
						<div className="flex items-center">
							<Tooltip>
								<TooltipTrigger asChild>
									<Button
										variant="ghost"
										size="icon-sm"
										aria-label={t("common.addProject")}
										onClick={() => setAddProjectOpen(true)}
										disabled={!environment}
									>
										<FolderPlus />
									</Button>
								</TooltipTrigger>
								<TooltipContent>{t("common.addProject")}</TooltipContent>
							</Tooltip>
							<Tooltip>
								<TooltipTrigger asChild>
									<Button
										variant="ghost"
										size="icon-sm"
										aria-label={t("common.newSession")}
										onClick={() => void newSession()}
										disabled={!environment}
									>
										<SquarePen />
									</Button>
								</TooltipTrigger>
								<TooltipContent>
									{t("sidebar.newSessionShortcut", { shortcut: shortcutLabels.newSession })}
								</TooltipContent>
							</Tooltip>
						</div>
					</div>

					<div className="px-3 pb-3">
						<Input
							aria-label={t("sidebar.search")}
							placeholder={t("sidebar.search")}
							value={search}
							onChange={(e) => useApp.setState({ search: e.target.value })}
							onKeyDown={(e) => {
								if (!e.nativeEvent.isComposing && e.key === "Escape") useApp.setState({ search: "" });
							}}
						/>
					</div>
					<nav className="flex-1 overflow-y-auto px-2 pb-2">
						{groups.length === 0 && pinned.length === 0 && (
							<div className="flex flex-col items-center px-2 py-6 text-center text-sm text-muted-foreground">
								{search ? (
									t("sidebar.noMatch")
								) : (
									<>
										{t("sidebar.noProjects")}
										<Button
											variant="outline"
											size="sm"
											className="mt-3"
											onClick={() => setAddProjectOpen(true)}
											disabled={!environment}
										>
											<FolderPlus />
											{t("common.addProject")}
										</Button>
									</>
								)}
							</div>
						)}
						{pinned.length > 0 && (
							<section className="mb-3" aria-label={t("sidebar.pinnedTitle")}>
								<h3 className="px-2 py-1 text-xs font-medium text-muted-foreground">{t("sidebar.pinnedTitle")}</h3>
								<ul>
									{pinned.map((session) => (
										<SessionRow
											key={session.sessionId}
											session={session}
											project={projectName(session.cwd, aliases.get(session.cwd))}
										/>
									))}
								</ul>
							</section>
						)}
						{pinned.length > 0 && groups.length > 0 && (
							<h3 className="px-2 py-1 text-xs font-medium text-muted-foreground">{t("sidebar.projectsTitle")}</h3>
						)}
						{groups.map((group) => {
							const displayName = projectName(group.cwd, group.alias);
							const collapsible = !search && group.sessions.length > COLLAPSED_SESSIONS;
							const open = expanded.has(group.cwd);
							// Past the limit, the rest folds; the active session stays visible below the fold while it is shut.
							const head = collapsible ? group.sessions.slice(0, COLLAPSED_SESSIONS) : group.sessions;
							const rest = collapsible ? group.sessions.slice(COLLAPSED_SESSIONS) : [];
							const activeInRest = open ? undefined : rest.find((session) => session.sessionId === activeSessionId);
							const shownCount =
								collapsible && !open
									? collapsedSessions(group.sessions, COLLAPSED_SESSIONS, activeSessionId).length
									: group.sessions.length;
							return (
								<section key={group.cwd} className="mb-3">
									<ContextMenu>
										<ContextMenuTrigger asChild>
											<div className="group/project flex items-center justify-between rounded-md py-1 pr-1 pl-2 data-[state=open]:bg-sidebar-accent/60">
												<span
													className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-sidebar-foreground/80"
													title={group.cwd}
												>
													<FolderOpen className="size-4 shrink-0 text-muted-foreground" />
													<span className="truncate">{displayName}</span>
													{group.pinned && <Pin className="size-3 shrink-0 text-muted-foreground" />}
												</span>
												<Button
													variant="ghost"
													size="icon-xs"
													aria-label={t("sidebar.newInProject", { path: group.cwd })}
													className="opacity-0 group-hover/project:opacity-100 group-focus-within/project:opacity-100"
													onClick={() => void newSession(group.cwd)}
												>
													<Plus />
												</Button>
											</div>
										</ContextMenuTrigger>
										<ContextMenuContent
											onCloseAutoFocus={(e) => {
												if (pendingRename.current !== group.cwd) return;
												e.preventDefault();
												pendingRename.current = null;
												setAliasInput(group.alias ?? "");
												setEditingCwd(group.cwd);
											}}
										>
											<ContextMenuItem onSelect={() => void newSession(group.cwd)}>
												{t("sidebar.newSession")}
											</ContextMenuItem>
											{canAlias && (
												<ContextMenuItem
													onSelect={() => {
														pendingRename.current = group.cwd;
													}}
												>
													{t("sidebar.renameProject")}
												</ContextMenuItem>
											)}
											<ContextMenuItem onSelect={() => openSettings("general", group.cwd)}>
												{t("sidebar.projectSettings")}
											</ContextMenuItem>
											<ContextMenuSeparator />
											<ContextMenuItem onSelect={() => void updateProject({ cwd: group.cwd, pinned: !group.pinned })}>
												{group.pinned ? t("sidebar.unpin") : t("sidebar.pin")}
											</ContextMenuItem>
											<ContextMenuItem onSelect={() => void updateProject({ cwd: group.cwd, hidden: !group.hidden })}>
												{group.hidden ? t("sidebar.unhide") : t("sidebar.hide")}
											</ContextMenuItem>
											{group.addedAt !== undefined && group.sessions.length === 0 && !search && (
												<ContextMenuItem onSelect={() => void updateProject({ cwd: group.cwd, addedAt: 0 })}>
													{t("sidebar.remove")}
												</ContextMenuItem>
											)}
										</ContextMenuContent>
									</ContextMenu>
									{group.sessions.length === 0 && !pinned.some((session) => session.cwd === group.cwd) && (
										<p className="py-1 pr-2 pl-7.5 text-xs text-muted-foreground/70">{t("sidebar.noSessions")}</p>
									)}
									<ul>
										{head.map((session) => (
											<SessionRow key={session.sessionId} session={session} />
										))}
									</ul>
									{rest.length > 0 && (
										<Collapse open={open}>
											<ul>
												{rest
													.filter((session) => session !== activeInRest)
													.map((session) => (
														<SessionRow key={session.sessionId} session={session} />
													))}
											</ul>
										</Collapse>
									)}
									{activeInRest && (
										<ul>
											<SessionRow session={activeInRest} />
										</ul>
									)}
									{collapsible && (
										<button
											type="button"
											aria-expanded={open}
											onClick={() => toggleExpanded(group.cwd)}
											className="w-full rounded-md py-1 pr-2 pl-7.5 text-left text-xs text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
										>
											{open
												? t("sidebar.showLess")
												: t("sidebar.showMore", { count: group.sessions.length - shownCount })}
										</button>
									)}
								</section>
							);
						})}
						{hidden > 0 && (
							<Button
								variant="ghost"
								size="sm"
								aria-expanded={showHidden}
								onClick={() => useApp.setState({ showHidden: !showHidden })}
							>
								{t(showHidden ? "sidebar.hideHidden" : "sidebar.showHidden", { count: hidden })}
							</Button>
						)}
					</nav>

					<div className="flex items-center gap-2 border-t px-3 py-2 text-xs text-muted-foreground">
						<EnvironmentSwitcher />
						<Button
							variant="ghost"
							size="icon-xs"
							aria-label={t("settings.title")}
							title={t("sidebar.settingsShortcut", { shortcut: shortcutLabels.settings })}
							disabled={!environment}
							onClick={() => openSettings()}
						>
							<Settings />
						</Button>
					</div>
				</div>
			</aside>
			<SidebarResizeHandle />
			<Dialog open={editingCwd !== null} onOpenChange={(open) => !open && setEditingCwd(null)}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t("sidebar.renameProject")}</DialogTitle>
						<DialogDescription>{t("sidebar.projectAliasHint")}</DialogDescription>
					</DialogHeader>
					<form
						className="grid gap-4"
						onSubmit={(e) => {
							e.preventDefault();
							if (!editingCwd || !canAlias) return;
							void updateProject({ cwd: editingCwd, alias: aliasInput.trim() || null });
							setEditingCwd(null);
						}}
					>
						<Input
							aria-label={t("sidebar.projectAlias")}
							placeholder={editingCwd ? projectName(editingCwd) : undefined}
							value={aliasInput}
							onFocus={(e) => e.target.select()}
							onChange={(e) => setAliasInput(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter" && e.nativeEvent.isComposing) e.preventDefault();
							}}
						/>
						<DialogFooter>
							<DialogClose asChild>
								<Button type="button" variant="outline">
									{t("common.cancel")}
								</Button>
							</DialogClose>
							<Button type="submit" disabled={!canAlias}>
								{t("common.save")}
							</Button>
						</DialogFooter>
					</form>
				</DialogContent>
			</Dialog>
		</>
	);
}
