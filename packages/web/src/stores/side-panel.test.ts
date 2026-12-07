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

it("reorders open file tabs", () => {
	const store = useSidePanel.getState();
	store.openFile(cwd, { target: "a.ts", cwd });
	store.openFile(cwd, { target: "b.ts", cwd });
	store.openFile(cwd, { target: "c.ts", cwd });
	const [a, b, c] = files();

	store.reorderFile(cwd, a!.key, c!.key);
	expect(files().map((f) => f.target)).toEqual(["b.ts", "c.ts", "a.ts"]);

	store.reorderFile(cwd, c!.key, b!.key);
	expect(files().map((f) => f.target)).toEqual(["c.ts", "b.ts", "a.ts"]);

	store.reorderFile(cwd, a!.key, "missing");
	expect(files().map((f) => f.target)).toEqual(["c.ts", "b.ts", "a.ts"]);
});
