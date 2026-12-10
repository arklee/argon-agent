import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useApp } from "@/stores/app";
import { useSidePanel } from "@/stores/side-panel";
import { useTrajectory } from "@/stores/trajectory";

/** Whether branch-changing actions are allowed now, and why not. */
export function useCanMutate(sessionId: string): { enabled: boolean; disabledReason?: string } {
	const { t } = useTranslation();
	const state = useApp((s) => s.sessionStates[sessionId]);
	if (!state) return { enabled: false };
	if (state.readOnly) return { enabled: false, disabledReason: t("trajectory.disabledReadOnly") };
	if (state.status !== "idle") return { enabled: false, disabledReason: t("trajectory.disabledRunning") };
	return { enabled: true };
}

function focusComposer() {
	requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>("#argon-composer")?.focus());
}

/** Leave the main-area trajectory for the chat (after an action that continues there). */
function backToChat(sessionId: string) {
	const panel = useSidePanel.getState();
	if (panel.treeExpandedSessionId === sessionId) panel.setTreeExpanded(undefined);
}

export function useSwitchBranch(sessionId: string) {
	const can = useCanMutate(sessionId);
	const [busy, setBusy] = useState(false);
	return {
		enabled: can.enabled && !busy,
		disabledReason: can.disabledReason,
		async run(leafId: string) {
			if (!can.enabled || busy) return;
			setBusy(true);
			const res = await useApp.getState().navigateSessionTree(sessionId, { targetId: leafId, toLatestLeaf: true });
			setBusy(false);
			if (res && !res.cancelled) void useTrajectory.getState().load(sessionId);
		},
	};
}

export function useEntryActions(sessionId: string) {
	const can = useCanMutate(sessionId);
	const [busy, setBusy] = useState(false);
	const guard = async (fn: () => Promise<void>) => {
		if (!can.enabled || busy) return;
		setBusy(true);
		try {
			await fn();
		} finally {
			setBusy(false);
		}
	};
	return {
		enabled: can.enabled && !busy,
		disabledReason: can.disabledReason,
		/** Put the user message back in the composer, on a new branch from before it. */
		editAndBranch: (userEntryId: string) =>
			guard(async () => {
				const res = await useApp.getState().navigateSessionTree(sessionId, { targetId: userEntryId });
				if (res && !res.cancelled) {
					backToChat(sessionId);
					focusComposer();
				}
			}),
		/** The next message continues from this entry. */
		branchFrom: (entryId: string) =>
			guard(async () => {
				const res = await useApp.getState().navigateSessionTree(sessionId, { targetId: entryId });
				if (res && !res.cancelled) {
					backToChat(sessionId);
					focusComposer();
				}
			}),
		clone: (entryId: string) =>
			guard(async () => {
				await useApp.getState().cloneBranch(sessionId, entryId);
				backToChat(sessionId);
			}),
		setLabel: (entryId: string, label: string) =>
			guard(async () => {
				const ok = await useApp.getState().setTreeEntryLabel(sessionId, entryId, label || undefined);
				if (ok) await useTrajectory.getState().load(sessionId);
			}),
	};
}

/** Show these entries in the chat: from the main area this switches back to the chat first. */
export function locateInChat(sessionId: string, entryIds: string[]) {
	if (entryIds.length === 0) return;
	backToChat(sessionId);
	// Let the transcript mount before it scrolls.
	requestAnimationFrame(() => useTrajectory.getState().requestScrollChat(sessionId, entryIds));
}
