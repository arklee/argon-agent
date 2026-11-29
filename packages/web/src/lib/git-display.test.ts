import { expect, it } from "vitest";
import { commitFileInfo, refBadges, remoteNames, splitPath } from "./git-display";

it("finds remotes from <remote>/HEAD and the upstream", () => {
	expect([...remoteNames([["origin/HEAD"], ["fork/HEAD", "main"]], "mirror/main")].sort()).toEqual([
		"fork",
		"mirror",
		"origin",
		"upstream",
	]);
});

it("folds remote twins into local branches and drops remote HEAD", () => {
	const remotes = remoteNames([]);
	expect(refBadges(["HEAD -> main", "origin/main", "origin/HEAD", "tag: v1"], remotes)).toEqual([
		{ kind: "branch", name: "main", head: true, synced: "origin/main" },
		{ kind: "tag", name: "v1" },
	]);
	expect(refBadges(["origin/codex/x", "codex/x", "origin/other"], remotes)).toEqual([
		{ kind: "branch", name: "codex/x", head: false, synced: "origin/codex/x" },
		{ kind: "remote", name: "origin/other" },
	]);
	expect(refBadges(["HEAD", "tag: v2"], remotes)).toEqual([{ kind: "head" }, { kind: "tag", name: "v2" }]);
	expect(refBadges(undefined, remotes)).toEqual([]);
});

it("reads the change kind from patch headers", () => {
	expect(commitFileInfo("diff --git a/x b/x\nnew file mode 100644\nindex 0..1\n@@ -0,0 +1 @@\n+x\n")).toEqual({
		kind: "added",
	});
	expect(commitFileInfo("diff --git a/x b/x\ndeleted file mode 100644\n@@ -1 +0,0 @@\n-x\n").kind).toBe("deleted");
	expect(commitFileInfo("diff --git a/a b/b\nsimilarity index 100%\nrename from a\nrename to b\n")).toEqual({
		kind: "renamed",
		origPath: "a",
	});
	expect(commitFileInfo("diff --git a/x b/x\nindex 1..2\n@@ -1 +1 @@\n-new file mode 1\n+y\n").kind).toBe("modified");
});

it("splits paths", () => {
	expect(splitPath("a/b/c.ts")).toEqual(["c.ts", "a/b"]);
	expect(splitPath("c.ts")).toEqual(["c.ts", ""]);
});
