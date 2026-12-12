import type { SessionState } from "@argon/shared";
import { ArrowLeft, Minimize2, Square } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AnsiBlock } from "@/components/AnsiBlock";
import { Composer } from "@/components/Composer";
import { ContextMeter } from "@/components/ContextMeter";
import { DiagnosticsPanel } from "@/components/DiagnosticsPanel";
import { FileEditorMainView } from "@/components/FilePanel";
import { InteractionCard } from "@/components/InteractionCard";
import { SessionInspectorMainView } from "@/components/inspector/SessionInspectorPanel";
import { McpPanel } from "@/components/McpPanel";
import { ProjectPicker } from "@/components/ProjectPicker";
import { ProjectTrustBanner, ProjectTrustIndicator } from "@/components/ProjectTrust";
import { QuickOpen, QuickOpenButton } from "@/components/QuickOpen";
import { PermissionPicker } from "@/components/SessionControls";
import { SessionMenu, SessionNameInput } from "@/components/SessionMenu";
import { SidePanel, SidePanelToggle } from "@/components/SidePanel";
import { SkillPicker } from "@/components/SkillPicker";
import { SubagentSteer, useCanSteerSubagent } from "@/components/SubagentSteer";
import { MainSubagentTabs } from "@/components/SubagentsPanel";
import { SubagentDock } from "@/components/subagents/SubagentDock";
import { SubagentFacts, SubagentLabel, SubagentStatusIcon } from "@/components/subagents/SubagentRow";
import { Transcript } from "@/components/Transcript";
import { Button } from "@/components/ui/button";
import { displayPath, formatTokens, sessionTitle, thinkingLevelLabel } from "@/lib/format";
import {
	backgroundSubagents,
	isActiveSubagent,
	stopSubagents,
	subagentParentOf,
	useAsyncSubagents,
	useSubagentInteractions,
	useSubagentParent,
} from "@/lib/subagents";
import { cn } from "@/lib/utils";
import { useSlot } from "@/slots/hooks";
import { getClient, useApp } from "@/stores/app";
import { cwdPanel, useSidePanel } from "@/stores/side-panel";
import { findToolCallBlock } from "@/tools";

export function ChatView({ session }: { session: SessionState }) {
	const { t } = useTranslation();
	const panelOpen = useSidePanel((s) => s.open);
	const hasSidePanel = useSlot("sidePanel.tab").length > 0;
	const panelVisible = panelOpen && hasSidePanel;
	const treeExpandedSessionId = useSidePanel((s) => s.treeExpandedSessionId);
	const editorExpanded = useSidePanel(
		(s) => s.editorExpandedCwd === session.cwd && cwdPanel(s, session.cwd).files.length > 0,
	);
	const connection = useApp((s) => s.connection);
	const environment = useApp((s) => s.environment);
	const summary = useApp((s) => s.sessions.find((x) => x.sessionId === session.sessionId));
	const respond = useApp((s) => s.respond);
	const abort = useApp((s) => s.abort);
	const returnToParent = useApp((s) => s.returnToParent);
	const hasParent = useApp((s) => Boolean(s.subagentParents[session.sessionId] || session.parentSessionId));
	const canSteer = useCanSteerSubagent(session);
	const asyncSubagents = useAsyncSubagents();
	const subagentParent = useSubagentParent(session);
	const bridged = useSubagentInteractions(session);
	const openSubagentSession = useApp((s) => s.openSubagentSession);
	useEffect(() => {
		const nextId = subagentParent?.record?.sessionId;
		const nextPath = subagentParent?.record?.sessionPath;
		if (session.readOnly && asyncSubagents && nextId && nextId !== session.sessionId && nextPath) {
			void openSubagentSession(nextPath);
		}
	}, [
		session.readOnly,
		session.sessionId,
		asyncSubagents,
		subagentParent?.record?.sessionId,
		subagentParent?.record?.sessionPath,
		openSubagentSession,
	]);
	const hasTree = connection?.status === "connected" && getClient().hasCapability("sessions.tree");
	const hasSkills = connection?.status === "connected" && connection.capabilities.includes("sessions.skills");
	const writable = useApp((s) => s.connection?.status === "connected" && !s.syncingSessions[session.sessionId]);
	const sending = useApp((s) => s.sendingPrompt?.sessionId === session.sessionId);
	// A first message on its way (or a run without one) already shows in the transcript.
	const empty =
		session.items.length === 0 && !session.retry && !sending && session.status === "idle" && !session.compacting;

	const [renaming, setRenaming] = useState<string>();
	const treeExpanded = hasTree && treeExpandedSessionId === session.sessionId;
	const firstUser = session.items.find((i) => i.kind === "user");
	const headerTitle =
		session.name ??
		(firstUser?.kind === "user" ? firstUser.text.split("\n")[0]?.slice(0, 80) : undefined) ??
		(summary ? sessionTitle(summary) : t("common.untitledSession"));

	return (
		<div
			data-side-panel-open={panelVisible ? "true" : undefined}
			className="@container/panels relative flex min-h-0 flex-1"
		>
			<div className={cn("flex min-w-0 flex-1 flex-col", panelOpen && "@max-[42.5rem]/panels:invisible")}>
				<header className="window-chat-header @container/header flex h-12 shrink-0 items-center gap-1 border-b border-border/50 px-4">
					{session.readOnly && hasParent && (
						<Button
							type="button"
							variant="ghost"
							size="icon-sm"
							aria-label={t("tools.subagent.back")}
							title={t("tools.subagent.back")}
							onClick={() => void returnToParent(session.sessionId)}
						>
							<ArrowLeft className="size-4" />
						</Button>
					)}
					<div className="min-w-0 flex-1">
						{!session.readOnly && renaming === session.sessionId ? (
							<SessionNameInput
								session={summary}
								initialName={headerTitle}
								className="max-w-sm"
								close={() => setRenaming(undefined)}
							/>
						) : !session.readOnly ? (
							<button
								type="button"
								onClick={() => setRenaming(session.sessionId)}
								title={[t("sessionMenu.clickToRename"), displayPath(session.cwd, environment?.homeDir)]
									.filter(Boolean)
									.join("\n")}
								className="-ml-1.5 inline-flex max-w-full items-center rounded-md px-1.5 py-1 text-left text-sm font-medium text-foreground transition-colors hover:bg-muted/70"
							>
								<span className="truncate">{headerTitle || t("common.untitledSession")}</span>
							</button>
						) : session.readOnly && subagentParent?.record ? (
							<div className="flex min-w-0 items-center gap-2">
								<SubagentStatusIcon
									status={subagentParent.record.status}
									waitingApproval={subagentParent.record.waitingApproval}
								/>
								<SubagentLabel record={subagentParent.record} />
								<span
									className="min-w-0 truncate text-sm font-medium text-foreground"
									title={displayPath(session.cwd, environment?.homeDir)}
								>
									{subagentParent.record.description || headerTitle || t("common.untitledSession")}
								</span>
								{subagentParent.record.round > 1 && (
									<span className="shrink-0 rounded bg-muted px-1.5 py-px text-[11px] text-muted-foreground">
										{t("subagents.round", { round: subagentParent.record.round })}
									</span>
								)}
							</div>
						) : (
							<div className="truncate text-sm font-medium" title={displayPath(session.cwd, environment?.homeDir)}>
								{headerTitle || t("common.untitledSession")}
							</div>
						)}
					</div>
					<div className="flex shrink-0 items-center gap-0.5">
						<DiagnosticsPanel session={session} />
						<ProjectTrustIndicator session={session} />
						{!session.readOnly && (
							<>
								<PermissionPicker session={session} />
								<McpPanel mcp={session.mcp} />
								{hasSkills && session.skills && (
									<SkillPicker key={session.sessionId} skills={session.skills} disabled={!writable} />
								)}
							</>
						)}
						{!session.readOnly && summary && (
							<SessionMenu header session={summary} onRename={() => setRenaming(session.sessionId)} />
						)}
						{session.readOnly && hasParent && (
							<Button
								type="button"
								variant="ghost"
								size="icon-xs"
								aria-label={t("tools.subagent.restoreToPanel")}
								title={t("tools.subagent.restoreToPanel")}
								onClick={() => {
									const parentId =
										useApp.getState().subagentParents[session.sessionId]?.sessionId ?? session.parentSessionId;
									void returnToParent(session.sessionId);
									if (parentId) useSidePanel.getState().inspectSubagentInPanel(parentId, session.sessionId);
								}}
							>
								<Minimize2 />
							</Button>
						)}
						<QuickOpenButton />
						<SidePanelToggle />
					</div>
				</header>
				{session.readOnly && hasParent && <MainSubagentTabs session={session} />}
				{empty ? (
					// Over the top of a blank session, so it never moves the centered composer when switching projects.
					<div className="relative z-10 h-0">
						<div className="absolute inset-x-0 top-0">
							<ProjectTrustBanner session={session} />
						</div>
					</div>
				) : (
					<ProjectTrustBanner session={session} />
				)}
				{treeExpanded ? (
					<SessionInspectorMainView session={session} />
				) : editorExpanded ? (
					<FileEditorMainView cwd={session.cwd} session={session} />
				) : (
					<>
						{empty ? (
							// A blank session: greeting, folder and composer sit together in the middle, like a draft.
							<div className="flex min-h-0 flex-[1] flex-col items-center justify-end gap-2 px-6 pb-4 text-center">
								{session.extensionChrome?.header?.length ? (
									// pi's setHeader: shown at the start of a session, above the chat.
									<AnsiBlock lines={session.extensionChrome.header} className="mb-4 max-w-full text-left" />
								) : null}
								<h1 className="text-2xl font-medium tracking-tight">{t("chat.welcome")}</h1>
							</div>
						) : (
							<Transcript key={`transcript:${session.sessionId}`} session={session} />
						)}

						{(() => {
							const allInteractions = [
								...session.pendingInteractions.map((interaction) => ({
									interaction,
									targetSessionId: session.sessionId,
								})),
								...(session.readOnly && asyncSubagents && bridged
									? bridged.interactions
											.filter((i) => !session.pendingInteractions.some((existing) => existing.id === i.id))
											.map((interaction) => ({
												interaction,
												targetSessionId: bridged.parentSessionId,
											}))
									: []),
							];
							if (allInteractions.length === 0) return null;
							return (
								// Disabled until the session is current again: an approval shown from before a reconnect
								// may already have been answered by another client.
								<fieldset
									disabled={!writable}
									aria-busy={!writable}
									className="mx-auto w-full min-w-0 max-w-3xl space-y-2 px-6 pb-2 disabled:opacity-60"
								>
									{allInteractions.map(({ interaction, targetSessionId }) => (
										<InteractionCard
											key={interaction.id}
											interaction={interaction}
											toolCall={
												interaction.kind === "tool_approval"
													? findToolCallBlock(session.items, interaction.toolCallId)
													: undefined
											}
											onRespond={(response) => void respond(interaction.id, response, targetSessionId)}
										/>
									))}
								</fieldset>
							);
						})()}

						{session.readOnly ? (
							<div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-2 border-t px-6 py-2.5">
								<div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
									{session.subagent?.agent ? (
										<span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium text-foreground">
											{session.subagent.agent}
										</span>
									) : (
										<span>{t("tools.subagent.readOnly")}</span>
									)}
									{session.model && (
										<span
											className="max-w-48 truncate font-mono text-[11px] text-foreground/80"
											title={`${session.model.provider}/${session.model.id}`}
										>
											{session.model.id}
										</span>
									)}
									{session.thinkingLevel && session.thinkingLevel !== "off" && (
										<span className="rounded bg-muted/70 px-1.5 py-0.5 text-[11px]">
											{thinkingLevelLabel(session.thinkingLevel, t)}
										</span>
									)}
									{session.contextUsage ? (
										<ContextMeter session={session} />
									) : session.lastUsage?.totalTokens ? (
										<span className="tabular-nums text-[11px]">
											{t("context.tokens", { tokens: formatTokens(session.lastUsage.totalTokens) })}
										</span>
									) : null}
									{subagentParent?.record && <SubagentFacts record={subagentParent.record} />}
								</div>
								<div className="flex shrink-0 items-center gap-2">
									{subagentParent?.record?.mode === "foreground" && subagentParent.record.status === "running" && (
										<Button
											type="button"
											variant="outline"
											size="sm"
											title={t("subagents.toBackgroundHint")}
											onClick={() => void backgroundSubagents(subagentParent.parentSessionId, subagentParent.id)}
										>
											{t("subagents.toBackground")}
										</Button>
									)}
									{(subagentParent?.record
										? isActiveSubagent(subagentParent.record.status)
										: session.status === "running") && (
										<Button
											type="button"
											variant="destructive"
											size="sm"
											onClick={() => {
												const parent = asyncSubagents ? subagentParentOf(session) : undefined;
												if (parent) void stopSubagents(parent.parentSessionId, parent.id);
												else void abort(session.sessionId);
											}}
										>
											<Square className="mr-1.5 size-3 fill-current" />
											{t("tools.subagent.stop")}
										</Button>
									)}
									{!subagentParent?.record && hasParent && (
										<Button
											type="button"
											variant="outline"
											size="sm"
											onClick={() => void returnToParent(session.sessionId)}
										>
											<ArrowLeft className="mr-1.5 size-3.5" />
											{t("tools.subagent.back")}
										</Button>
									)}
								</div>
								{canSteer && <SubagentSteer session={session} />}
							</div>
						) : (
							<>
								<SubagentDock session={session} />
								<Composer key={`composer:${session.sessionId}`} session={session} />
								{/* Keeps the composer in the middle of a blank session, folder below; it drops to the bottom once the chat starts. */}
								{empty && (
									<div className="-mt-3 flex flex-1 justify-center">
										{session.readOnly ? null : (
											<div className="h-fit">
												<ProjectPicker session={session} />
											</div>
										)}
									</div>
								)}
							</>
						)}
					</>
				)}
			</div>
			<SidePanel cwd={session.cwd} />
			<QuickOpen cwd={session.cwd} />
		</div>
	);
}
