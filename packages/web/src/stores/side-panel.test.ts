import { Activity } from "lucide-react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { currentPage } from "@/gui/runtime/navigation";
import { registerSlot, useSlots } from "@/slots/registry";
import { useApp } from "./app";
import { cwdPanel, editorInMain, useSidePanel } from "./side-panel";

const cwd = "/repo";
const tab = {
	id: "test",
	icon: Activity,
	title: () => "Test",
	component: () => null,
	main: { scope: "session" as const, component: () => null },
};
const editor = { ...tab, id: "files", main: { scope: "workspace" as const, component: () => null } };
const pageFor = (id: string) => currentPage(useSidePanel.getState().mainViews, id);
let overlay = false;

beforeEach(() => {
	overlay = false;
	useSidePanel.setState(useSidePanel.getInitialState(), true);
	return useSidePanel.getState().bindHost({
		activeSession: () => {
			const sessionId = useApp.getState().activeSessionId;
			return sessionId ? { sessionId, cwd } : undefined;
		},
		coversMain: () => overlay,
	});
});
afterEach(() => {
	useSlots.setState(useSlots.getInitialState(), true);
	useApp.setState(useApp.getInitialState(), true);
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

it("reuses ordinary absolute targets between tree and chat in either order", () => {
	const store = useSidePanel.getState();
	const target = "/repo/a.ts";
	store.openFile(cwd, { target, cwd, literal: true, resolved: target });
	const key = files()[0]!.key;
	store.openFile(cwd, { target, cwd });
	expect(files()).toMatchObject([{ key, resolved: target }]);
	store.openFile(cwd, { target, cwd, literal: true });
	expect(files()).toMatchObject([{ key, resolved: target }]);
});

it("distinguishes exact names from line links and merges anchors onto the active tab on rename", () => {
	const store = useSidePanel.getState();
	const path = "/repo/a.md";
	const target = `${path}:12`;
	store.openFile(cwd, { target, cwd, literal: true, resolved: target });
	store.openFile(cwd, { target, cwd, resolved: path });
	store.openFile(cwd, { target: `${path}:34`, cwd, resolved: path, preview: false });
	expect(files()).toHaveLength(3);
	const moved = "/repo/b.md:42";
	store.pathMoved(cwd, path, moved);
	expect(files()).toMatchObject([
		{ target, resolved: target, literal: true },
		{ target: moved, resolved: moved, literal: true, preview: false },
	]);
	expect(cwdPanel(useSidePanel.getState(), cwd).active).toBe(files()[1]?.key);
});

it("leaves unrelated tabs alone", () => {
	const store = useSidePanel.getState();
	store.openFile(cwd, { target: "/repo/src-other/b.ts", cwd });
	store.pathMoved(cwd, "/repo/src", "/repo/lib");
	store.pathRemoved(cwd, "/repo/src");
	expect(files().map((f) => f.target)).toEqual(["/repo/src-other/b.ts"]);
});

it("returns to the workspace editor after a session page, and collapses when the last tab closes", () => {
	useApp.setState({ activeSessionId: "sess-1" });
	const store = useSidePanel.getState();
	store.openFile(cwd, { target: "src/a.ts", cwd });
	const key = files()[0]!.key;

	registerSlot("sidePanel.tab", tab);
	registerSlot("sidePanel.tab", editor);
	store.expandTab("sess-1", "files");
	store.expandTab("sess-1", tab.id);
	expect(editorInMain(useSidePanel.getState(), cwd, "sess-1")).toBe(false);
	expect(editorInMain(useSidePanel.getState(), cwd, "sess-2")).toBe(true);
	store.leaveMain(pageFor("sess-1")!);
	expect(editorInMain(useSidePanel.getState(), cwd, "sess-1")).toBe(true);
	store.expandTab("sess-1", tab.id);
	store.expandTab("sess-1", "files");
	expect(currentPage(useSidePanel.getState().mainViews, "sess-1")).toBeUndefined();
	store.closeFile(cwd, key);
	expect(useSidePanel.getState().mainViews).toEqual([]);
});

it("keeps workspace selection on eviction but removes a deleted editor beneath a session page", () => {
	const store = useSidePanel.getState();
	useApp.setState({ activeSessionId: "a" });
	registerSlot("sidePanel.tab", editor);
	registerSlot("sidePanel.tab", tab);
	store.expandTab("a", "files");
	expect(useSidePanel.getState().mainViews).toEqual([]);
	store.openFile(cwd, { target: "/repo/one.md" });
	store.openFile(cwd, { target: "/repo/two.md" });
	const [one, two] = files();
	store.setFileView(cwd, two!.key, { preview: false, view: "file" });
	store.reorderFile(cwd, two!.key, one!.key);
	store.expandTab("a", "files");
	store.expandTab("a", tab.id);
	store.forgetViews("a");
	expect(editorInMain(useSidePanel.getState(), cwd, "b")).toBe(true);
	expect(editorInMain(useSidePanel.getState(), "/elsewhere", "b")).toBe(false);
	expect(cwdPanel(useSidePanel.getState(), cwd)).toMatchObject({
		active: two!.key,
		files: [{ key: two!.key, preview: false, view: "file" }, one],
	});
	store.expandTab("a", tab.id);
	store.pathRemoved(cwd, cwd);
	expect(pageFor("a")?.tab).toBe(tab.id);
	store.leaveMain(pageFor("a")!);
	expect(useSidePanel.getState().mainViews).toEqual([]);
});

it("on narrow screens workspace Back reveals chat, Dock reopens Files", () => {
	overlay = true;
	useApp.setState({ activeSessionId: "a" });
	registerSlot("sidePanel.tab", editor);
	const store = useSidePanel.getState();
	store.openFile(cwd, { target: "a.md" });
	store.expandTab("a", "files");
	const page = currentPage(useSidePanel.getState().mainViews, "a", cwd)!;
	expect(page.overlay).toBe(true);
	store.leaveMain(page);
	expect(useSidePanel.getState()).toMatchObject({ open: false, mainViews: [] });
	store.show("files");
	store.expandTab("a", "files");
	expect(store.leaveMain(page, true)).toBe(false);
	store.leaveMain(currentPage(useSidePanel.getState().mainViews, "a", cwd)!, true);
	expect(useSidePanel.getState()).toMatchObject({ open: true, tab: "files", mainViews: [] });
});

it("keeps Back separate from docking and restores a temporarily hidden overlay", () => {
	const store = useSidePanel.getState();
	useApp.setState({ activeSessionId: "a" });
	registerSlot("sidePanel.tab", tab);
	store.show(tab.id);
	store.expandTab("a", tab.id);
	store.setOpen(false);
	store.leaveMain(pageFor("a")!);
	expect(useSidePanel.getState().open).toBe(false);
	store.show(tab.id);
	store.expandTab("a", tab.id);
	store.show("files");
	store.leaveMain(pageFor("a")!, true);
	expect(useSidePanel.getState()).toMatchObject({ open: true, tab: tab.id });
	overlay = true;
	store.expandTab("a", tab.id);
	expect(useSidePanel.getState().open).toBe(false);
	store.leaveMain(pageFor("a")!);
	expect(useSidePanel.getState()).toMatchObject({ open: true, tab: tab.id });
	store.returnToChat("a", cwd);
	expect(useSidePanel.getState().open).toBe(false);
});

it("ignores late host cleanup and rejects navigation after the panel unmounts", () => {
	const store = useSidePanel.getState();
	registerSlot("sidePanel.tab", tab);
	const detachFirst = store.bindHost({ activeSession: () => ({ sessionId: "a", cwd }), coversMain: () => false });
	const detachSecond = store.bindHost({ activeSession: () => ({ sessionId: "b", cwd }), coversMain: () => false });
	detachFirst();
	store.expandTab("b", tab.id);
	const page = pageFor("b")!;
	expect(page).toBeDefined();
	detachSecond();
	expect(store.leaveMain(page, true)).toBe(false);
	store.returnToChat("b", cwd);
	expect(pageFor("b")).toBe(page);
});

it("guards late actions, unregisters every page of the old tab and forgets views on disconnect", () => {
	const store = useSidePanel.getState();
	useApp.setState({ activeSessionId: "a" });
	store.expandTab("a", tab.id);
	expect(pageFor("a")).toBeUndefined();
	const off = registerSlot("sidePanel.tab", tab);
	store.expandTab("b", tab.id);
	expect(pageFor("b")).toBeUndefined();
	store.expandTab("a", tab.id);
	const a = pageFor("a")!;
	useApp.setState({ activeSessionId: "b" });
	store.expandTab("b", tab.id);
	expect(store.leaveMain(a, true)).toBe(false);
	store.returnToChat("a", cwd);
	expect(pageFor("a")).toBe(a);
	expect(pageFor("b")).toBeDefined();
	registerSlot("sidePanel.tab", { ...tab });
	expect(useSidePanel.getState().mainViews).toEqual([]);
	store.expandTab("b", tab.id);
	off();
	expect(pageFor("b")).toBeDefined();
	useApp.getState().disconnect();
	expect(useSidePanel.getState().mainViews).toEqual([]);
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
