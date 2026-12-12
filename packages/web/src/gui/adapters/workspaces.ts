import { useApp } from "@/stores/app";
import { moveDrafts, pruneDrafts } from "@/stores/editor-drafts";
import { useReviewComments } from "@/stores/review-comments";
import { type CwdPanelState, useSidePanel } from "@/stores/side-panel";
import { watchFileNavigation } from "./file-navigation";

interface Workspaces {
	byCwd: Record<string, CwdPanelState>;
	review: ReturnType<typeof useReviewComments.getState>;
}

/** Move the buffers before publishing the new tab paths: the old paths are pruned synchronously. */
export function moveWorkspacePath(cwd: string, from: string, to: string) {
	moveDrafts(cwd, from, to);
	useSidePanel.getState().pathMoved(cwd, from, to);
}

/** Only the active environment's workspaces are visible to the panel, Quick Open and comment trays. */
export function watchWorkspaces() {
	const inactive = new Map<string, Workspaces>();
	const stopEnvironment = useApp.subscribe((next, prev) => {
		const from = prev.environment?.id;
		const to = next.environment?.id;
		// A transport retry keeps the environment, even while disconnected.
		if (from === to) return;
		if (from !== undefined)
			inactive.set(from, { byCwd: useSidePanel.getState().byCwd, review: useReviewComments.getState() });
		const saved = to === undefined ? undefined : inactive.get(to);
		if (to !== undefined) inactive.delete(to);
		useSidePanel.setState({ byCwd: saved?.byCwd ?? {}, mainViews: [], subagentDetailByParent: {} });
		useReviewComments.setState(saved?.review ?? useReviewComments.getInitialState(), true);
	});
	// The last close can unmount both views. Cleanup belongs to the workspace, not either component.
	const stopFiles = useSidePanel.subscribe((next, prev) => {
		if (next.byCwd === prev.byCwd) return;
		for (const [cwd, { files }] of Object.entries(next.byCwd)) {
			const previous = prev.byCwd[cwd]?.files;
			if (!previous || previous === files) continue;
			pruneDrafts(cwd, new Set(files.flatMap((file) => (file.resolved ? [file.resolved] : []))));
		}
	});
	const stopNavigation = watchFileNavigation();
	return () => {
		stopNavigation();
		stopEnvironment();
		stopFiles();
	};
}
