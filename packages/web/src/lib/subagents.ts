import type { SessionState, SubagentRecord, SubagentStatus } from "@argon/shared";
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

export function findSubagent(state: SessionState | undefined, id: string | undefined): SubagentRecord | undefined {
	if (!state || !id) return undefined;
	return state.subagents?.find((record) => record.id === id);
}

/** The record for `id` in `sessionId`'s state, live. */
export function useSubagent(sessionId: string | undefined, id: string | undefined): SubagentRecord | undefined {
	return useApp((s) => (sessionId ? findSubagent(s.sessionStates[sessionId], id) : undefined));
}

/** Parent session and record id when `state` is a subagent's child session. */
export function subagentParentOf(state: SessionState): { parentSessionId: string; id: string } | undefined {
	const parentSessionId = useApp.getState().subagentParents[state.sessionId]?.sessionId ?? state.parentSessionId;
	const id = state.subagent?.id;
	return parentSessionId && id ? { parentSessionId, id } : undefined;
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
