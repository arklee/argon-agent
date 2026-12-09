import type { Interaction, SessionState, SubagentRecord, SubagentStatus } from "@argon/shared";
import { useMemo } from "react";
import { toast } from "sonner";
import { t } from "@/i18n";
import { getClient, useApp } from "@/stores/app";
import { useSidePanel } from "@/stores/side-panel";

/** Background subagents (D47) are available on this connection. */
export function useAsyncSubagents(): boolean {
	return useApp((s) => s.connection?.status === "connected" && s.connection.capabilities.includes("subagents.async"));
}

export function isActiveSubagent(status: SubagentStatus): boolean {
	return status === "queued" || status === "running";
}

/** Sort active subagents so those waiting on approval surface first, then running, then queued. */
export function sortActiveSubagents(records: readonly SubagentRecord[]): SubagentRecord[] {
	const rank = (r: SubagentRecord) =>
		r.waitingApproval && r.status === "running" ? 0 : r.status === "running" ? 1 : 2;
	return [...records].sort((a, b) => rank(a) - rank(b));
}

export function findSubagent(
	state: SessionState | undefined,
	id: string | undefined,
	toolCallId?: string,
): SubagentRecord | undefined {
	if (!state) return undefined;
	if (id) return state.subagents?.find((record) => record.id === id);
	if (toolCallId) return state.subagents?.find((record) => record.toolCallId === toolCallId);
	return undefined;
}

/** The record for `id` (or `toolCallId` while foreground is starting) in `sessionId`'s state, live. */
export function useSubagent(
	sessionId: string | undefined,
	id: string | undefined,
	toolCallId?: string,
): SubagentRecord | undefined {
	return useApp((s) => (sessionId ? findSubagent(s.sessionStates[sessionId], id, toolCallId) : undefined));
}

function matchSubagentRecord(
	state: SessionState,
	subagents: readonly SubagentRecord[] | undefined,
): SubagentRecord | undefined {
	if (!subagents) return undefined;
	if (state.subagent?.id) return subagents.find((r) => r.id === state.subagent!.id);
	return subagents.find(
		(r) => (state.sessionPath && r.sessionPath === state.sessionPath) || r.sessionId === state.sessionId,
	);
}

/** Parent session and record id when `state` is a subagent's child session. */
export function subagentParentOf(state: SessionState): { parentSessionId: string; id: string } | undefined {
	const app = useApp.getState();
	const parentSessionId = app.subagentParents[state.sessionId]?.sessionId ?? state.parentSessionId;
	if (!parentSessionId) return undefined;
	const id = state.subagent?.id ?? matchSubagentRecord(state, app.sessionStates[parentSessionId]?.subagents)?.id;
	return id ? { parentSessionId, id } : undefined;
}

/** Reactive parent session and record when `state` is a subagent's child session. */
export function useSubagentParent(
	state: SessionState | undefined,
): { parentSessionId: string; id: string; record?: SubagentRecord } | undefined {
	const parentSessionId = useApp((s) =>
		state ? (s.subagentParents[state.sessionId]?.sessionId ?? state.parentSessionId) : undefined,
	);
	const subagents = useApp((s) => (parentSessionId ? s.sessionStates[parentSessionId]?.subagents : undefined));
	if (!state || !parentSessionId) return undefined;
	const record = matchSubagentRecord(state, subagents);
	const id = state.subagent?.id ?? record?.id;
	return id ? { parentSessionId, id, record } : undefined;
}

/** Pending interactions on the parent session belonging to this subagent child session. */
export function useSubagentInteractions(
	state: SessionState | undefined,
): { parentSessionId: string; interactions: Interaction[] } | undefined {
	const parent = useSubagentParent(state);
	const parentPending = useApp((s) =>
		parent ? s.sessionStates[parent.parentSessionId]?.pendingInteractions : undefined,
	);
	return useMemo(() => {
		if (!parent) return undefined;
		const interactions = (parentPending ?? []).filter((i) => i.subagent?.id === parent.id);
		return { parentSessionId: parent.parentSessionId, interactions };
	}, [parent, parentPending]);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Open a subagent's child session: in the side panel when the parent is being viewed (keeps the parent
 * transcript in view), otherwise as the main view.
 */
export async function openSubagent(record: SubagentRecord, inPanel = true): Promise<void> {
	if (!record.sessionPath) return;
	const app = useApp.getState();
	const activeId = app.activeSessionId;
	const active = activeId ? app.sessionStates[activeId] : undefined;
	if (inPanel && activeId && active && !active.readOnly) {
		const state = await app.inspectSubagentSession(record.sessionPath);
		if (state) useSidePanel.getState().inspectSubagentInPanel(activeId, state.sessionId);
		return;
	}
	await app.openSubagentSession(record.sessionPath);
}

/** `subagents.steer`: message a subagent whatever its state. Resolves true when sent. */
export async function steerSubagent(sessionId: string, target: string, text: string): Promise<boolean> {
	try {
		const { disposition } = await getClient().request("subagents.steer", {
			sessionId,
			target,
			text,
			clientMessageId: crypto.randomUUID(),
		});
		toast.success(t(`subagents.steerResult.${disposition}`));
		return true;
	} catch (error) {
		toast.error(t("tools.subagent.steerFailed", { error: errorMessage(error) }));
		return false;
	}
}

export async function stopSubagents(sessionId: string, target?: string): Promise<void> {
	try {
		await getClient().request("subagents.stop", target ? { sessionId, target } : { sessionId });
	} catch (error) {
		toast.error(t("subagents.stopFailed", { error: errorMessage(error) }));
	}
}

export async function backgroundSubagents(sessionId: string, target?: string): Promise<void> {
	try {
		await getClient().request("subagents.background", target ? { sessionId, target } : { sessionId });
	} catch (error) {
		toast.error(t("subagents.backgroundFailed", { error: errorMessage(error) }));
	}
}

export async function deliverHeldSubagents(sessionId: string): Promise<void> {
	try {
		await getClient().request("subagents.deliver", { sessionId });
	} catch (error) {
		toast.error(t("subagents.deliverFailed", { error: errorMessage(error) }));
	}
}

/** Elapsed time of the current round: running uses now, finished uses its end. */
export function subagentElapsed(record: SubagentRecord, now: number): number | undefined {
	if (!record.startedAt) return undefined;
	return (record.endedAt ?? now) - record.startedAt;
}
