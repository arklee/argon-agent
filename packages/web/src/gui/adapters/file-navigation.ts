import type { FileDiff } from "@argon/shared";
import { useMemo } from "react";
import { create } from "zustand";
import { shallow } from "zustand/shallow";
import { workSessionId } from "@/slots/hooks";
import { isOwnerAvailable, useSlots } from "@/slots/registry";
import { useApp } from "@/stores/app";
import { cwdPanel, useSidePanel } from "@/stores/side-panel";

/** Web-only UI3 contract. A resolution base is not a workspace selector. */
export type FileLocation =
	| { target: string; relativeTo?: string; literal?: boolean; diffs?: FileDiff[]; view?: "file" | "changes" }
	| { path: string; commentId: string };

export interface FileNavigationService {
	readonly id: string;
	readonly major: number;
	open(workspace: string, location: FileLocation): void;
}

const contract = { id: "files.open", major: 1 } as const;

export const fileNavigationService: FileNavigationService = {
	...contract,
	open(workspace, location) {
		const panel = useSidePanel.getState();
		if ("commentId" in location) {
			const tab = cwdPanel(panel, workspace).files.find((f) => f.resolved === location.path);
			panel.openFile(workspace, {
				...(tab ?? { target: location.path, cwd: workspace, literal: true }),
				view: "file",
				preview: false,
				commentId: location.commentId,
			});
			return;
		}
		const { target, relativeTo, literal, diffs, view } = location;
		panel.openFile(workspace, { target, cwd: relativeTo ?? workspace, literal, diffs, view });
	},
};

export interface FileNavigation {
	readonly cwd: string;
	readonly signal: AbortSignal;
	open(location: FileLocation): boolean;
}

const useBinding = create<{ files?: FileNavigation }>(() => ({}));

export function getFileNavigation() {
	return useBinding.getState().files;
}

export function useFileNavigation(cwd?: string) {
	return useBinding(({ files }) => (cwd === undefined || files?.cwd === cwd ? files : undefined));
}

function target() {
	const app = useApp.getState();
	const { connection, activeSessionId: display } = app;
	if (connection?.status !== "connected" || !display || app.unloadedSessions[display]) return;
	const cwd = app.sessionStates[display]?.cwd;
	if (cwd === undefined) return;
	const { entries, globalExtensions } = useSlots.getState();
	const entry = entries["sidePanel.tab"].find((item) => item.id === "files");
	const service = entry?.fileNavigation;
	if (!entry || service?.id !== contract.id || service.major !== contract.major) return;
	const owner = workSessionId(app);
	const session = owner && !app.unloadedSessions[owner] ? app.sessionStates[owner] : undefined;
	if (!isOwnerAvailable(entry.owner, { session, capabilities: connection.capabilities, globalExtensions })) return;
	return { connection, environment: app.environment?.id, display, owner, cwd, entry, service };
}

/** Observe transitions synchronously, including A → B → A within a single React render. */
export function watchFileNavigation() {
	let previous: ReturnType<typeof target>;
	let controller: AbortController | undefined;
	function refresh() {
		const next = target();
		if (shallow(previous, next)) return;
		previous = next;
		controller?.abort();
		if (!next) {
			useBinding.setState({ files: undefined });
			return;
		}
		controller = new AbortController();
		const { signal } = controller;
		const { cwd, service } = next;
		useBinding.setState({
			files: {
				cwd,
				signal,
				open(location) {
					if (signal.aborted || !shallow(next, target())) return false;
					service.open(cwd, location);
					return true;
				},
			},
		});
	}
	const stopApp = useApp.subscribe(refresh);
	const stopSlots = useSlots.subscribe(refresh);
	refresh();
	return () => {
		stopApp();
		stopSlots();
		controller?.abort();
		useBinding.setState({ files: undefined });
	};
}

/** Private Quick Open projection; the navigation handle itself grants no file or history access. */
export function useRecentFiles({ cwd }: FileNavigation) {
	const tabs = useSidePanel((s) => cwdPanel(s, cwd).files);
	return useMemo(
		() =>
			tabs.map((file) => ({
				path: file.resolved ?? file.target,
				target: file.target,
				literal: file.literal,
				relativeTo: file.cwd,
			})),
		[tabs],
	);
}
