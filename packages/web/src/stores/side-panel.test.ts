import { beforeEach, expect, it } from "vitest";
import { cwdPanel, useSidePanel } from "./side-panel";

const cwd = "/repo";

beforeEach(() => {
	useSidePanel.setState({ byCwd: {} });
});

function files() {
	return cwdPanel(useSidePanel.getState(), cwd).files;
}

it("follows a tab opened by a relative target through rename and delete", () => {
	const store = useSidePanel.getState();
	store.openFile(cwd, { target: "src/a.ts:12", cwd });
	const key = files()[0]!.key;
	// What fs.readFile reported when the tab was shown.
	store.setResolved(cwd, key, "/repo/src/a.ts");

	store.pathMoved(cwd, "/repo/src", "/repo/lib");
	const moved = files()[0]!;
	expect(moved).toMatchObject({ target: "/repo/lib/a.ts", resolved: "/repo/lib/a.ts" });
	expect(cwdPanel(useSidePanel.getState(), cwd).active).toBe(moved.key);

	store.pathRemoved(cwd, "/repo/lib/a.ts");
	expect(files()).toEqual([]);
	expect(cwdPanel(useSidePanel.getState(), cwd).active).toBeUndefined();
});

it("keeps the resolved path when the same target is opened again", () => {
	const store = useSidePanel.getState();
	store.openFile(cwd, { target: "src/a.ts", cwd });
	store.setResolved(cwd, files()[0]!.key, "/repo/src/a.ts");
	store.openFile(cwd, { target: "src/a.ts", cwd });
	expect(files()[0]!.resolved).toBe("/repo/src/a.ts");
});

it("leaves unrelated tabs alone", () => {
	const store = useSidePanel.getState();
	store.openFile(cwd, { target: "/repo/src-other/b.ts", cwd });
	store.pathMoved(cwd, "/repo/src", "/repo/lib");
	store.pathRemoved(cwd, "/repo/src");
	expect(files().map((f) => f.target)).toEqual(["/repo/src-other/b.ts"]);
});

it("keeps main-area editor mutually exclusive with tree and collapses when last tab closes", () => {
	const store = useSidePanel.getState();
	store.openFile(cwd, { target: "src/a.ts", cwd });
	const key = files()[0]!.key;

	store.setTreeExpanded("sess-1");
	expect(useSidePanel.getState().treeExpandedSessionId).toBe("sess-1");

	store.setEditorExpanded(cwd);
	expect(useSidePanel.getState().editorExpandedCwd).toBe(cwd);
	expect(useSidePanel.getState().treeExpandedSessionId).toBeUndefined();

	store.setTreeExpanded("sess-2");
	expect(useSidePanel.getState().editorExpandedCwd).toBeUndefined();

	store.setEditorExpanded(cwd);
	store.closeFile(cwd, key);
	expect(useSidePanel.getState().editorExpandedCwd).toBeUndefined();
});

it("applies mutation receipts to upstream resolved tabs and git history across panels", () => {
	const store = useSidePanel.getState();
	for (const panel of [cwd, "/other"]) {
		store.openFile(panel, { target: "src/a.ts:12", cwd });
		const key = cwdPanel(useSidePanel.getState(), panel).files[0]!.key;
		store.setResolved(panel, key, "/repo/src/a.ts");
		store.setExpanded(panel, "/repo/src", true);
		store.openFileHistory(panel, "/repo/src/a.ts", { repoPath: "src/a.ts" });
	}
	store.applyFileChange("/repo/src", "/repo/lib", false);
	for (const panel of [cwd, "/other"]) {
		const state = cwdPanel(useSidePanel.getState(), panel);
		expect(state.files[0]).toMatchObject({ target: "/repo/lib/a.ts", resolved: "/repo/lib/a.ts", literal: true });
		expect(state.active).toBe(state.files[0]!.key);
		expect(state.expanded).toEqual(["/repo/lib"]);
		expect(state.fileHistory).toMatchObject({ path: "/repo/lib/a.ts", repoPath: undefined });
	}
	store.applyFileChange("/repo/lib", undefined, false);
	expect(files()[0]?.deleted).toBe(true);
	expect(cwdPanel(useSidePanel.getState(), cwd).fileHistory).toBeUndefined();
});
