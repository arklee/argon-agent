import type { SessionTreeNode, SessionTreeSnapshot } from "@argon/shared";
import { describe, expect, it } from "vitest";
import {
	ancestorIdsOf,
	layoutCompactTree,
	layoutSessionTree,
	TREE_H_GAP,
	TREE_MILESTONE_HEIGHT,
	TREE_STEP_LIST_PADDING,
	TREE_STEP_ROW_HEIGHT,
	TREE_TURN_COMPACT_HEIGHT,
	TREE_TURN_WIDTH,
	TREE_V_GAP,
} from "./tree-layout.ts";

function makeNode(
	id: string,
	parentId: string | null,
	childIds: string[],
	overrides?: Partial<SessionTreeNode>,
): SessionTreeNode {
	return {
		id,
		parentId,
		childIds,
		kind: "turn",
		entryIds: [id],
		headEntryId: id,
		tailEntryId: id,
		timestamp: 1000,
		toolCallCount: 0,
		llmCallCount: 1,
		steps: [
			{
				entryId: id,
				kind: "user",
				timestamp: 1000,
				preview: id,
			},
		],
		isOnActivePath: false,
		isActiveLeaf: false,
		...overrides,
	};
}

describe("layoutSessionTree", () => {
	it("places sibling branches without horizontal overlap and centers the parent", () => {
		const snapshot: SessionTreeSnapshot = {
			sessionId: "s1",
			activeLeafId: "b2",
			rootIds: ["root"],
			branchCount: 2,
			nodes: [
				makeNode("root", null, ["b1", "b2"], { isOnActivePath: true }),
				makeNode("b1", "root", []),
				makeNode("b2", "root", [], { isOnActivePath: true, isActiveLeaf: true }),
			],
		};

		const layout = layoutSessionTree(snapshot);
		const root = layout.nodeMap.get("root")!;
		const b1 = layout.nodeMap.get("b1")!;
		const b2 = layout.nodeMap.get("b2")!;

		expect(b1.y).toBe(TREE_TURN_COMPACT_HEIGHT + TREE_V_GAP);
		expect(b2.y).toBe(b1.y);
		expect(b2.x - (b1.x + b1.width)).toBe(TREE_H_GAP);
		expect(root.x + root.width / 2).toBeCloseTo((b1.x + b2.x + b2.width) / 2);
		expect(layout.edges).toHaveLength(2);
		expect(layout.edges.find((e) => e.toId === "b2")?.isActive).toBe(true);
		expect(layout.edges.find((e) => e.toId === "b1")?.isActive).toBe(false);
	});

	it("pushes descendants down when a multi-step Turn node is expanded", () => {
		const snapshot: SessionTreeSnapshot = {
			sessionId: "s1",
			activeLeafId: "child",
			rootIds: ["root"],
			branchCount: 1,
			nodes: [
				makeNode("root", null, ["child"], {
					steps: [
						{ entryId: "u1", kind: "user", timestamp: 1, preview: "u" },
						{ entryId: "a1", kind: "llm_call", timestamp: 2, preview: "a1" },
						{ entryId: "tr1", kind: "tool_result", timestamp: 3, preview: "tr1" },
					],
				}),
				makeNode("child", "root", [], { kind: "compaction" }),
			],
		};

		const compact = layoutSessionTree(snapshot, new Set());
		const expanded = layoutSessionTree(snapshot, new Set(["root"]));

		const compactRoot = compact.nodeMap.get("root")!;
		const expandedRoot = expanded.nodeMap.get("root")!;
		const expectedExpandedHeight = TREE_TURN_COMPACT_HEIGHT + 3 * TREE_STEP_ROW_HEIGHT + TREE_STEP_LIST_PADDING;

		expect(compactRoot.height).toBe(TREE_TURN_COMPACT_HEIGHT);
		expect(expandedRoot.height).toBe(expectedExpandedHeight);
		expect(expandedRoot.expanded).toBe(true);
		expect(expanded.nodeMap.get("child")!.y).toBe(expectedExpandedHeight + TREE_V_GAP);
		expect(expanded.nodeMap.get("child")!.height).toBe(TREE_MILESTONE_HEIGHT);
	});

	it("lays out multiple roots side by side without overlap and computes ancestors", () => {
		const snapshot: SessionTreeSnapshot = {
			sessionId: "s1",
			activeLeafId: "c1",
			rootIds: ["r1", "r2"],
			branchCount: 2,
			nodes: [makeNode("r1", null, ["c1"]), makeNode("c1", "r1", []), makeNode("r2", null, [])],
		};

		const layout = layoutSessionTree(snapshot);
		const r1 = layout.nodeMap.get("r1")!;
		const r2 = layout.nodeMap.get("r2")!;

		expect(r1.width).toBe(TREE_TURN_WIDTH);
		expect(r2.x).toBeGreaterThanOrEqual(r1.x + r1.width + TREE_H_GAP);
		expect([...ancestorIdsOf(snapshot, "c1")]).toEqual(["c1", "r1"]);
	});
});

describe("layoutCompactTree", () => {
	it("pins the active path to lane 0 and orders parents before children", () => {
		const snapshot: SessionTreeSnapshot = {
			sessionId: "s1",
			activeLeafId: "t3",
			rootIds: ["t1"],
			branchCount: 2,
			nodes: [
				makeNode("t1", null, ["t2", "alt"], { timestamp: 100, isOnActivePath: true }),
				makeNode("alt", "t1", [], { timestamp: 200 }),
				makeNode("t2", "t1", ["t3"], { timestamp: 300, isOnActivePath: true }),
				makeNode("t3", "t2", [], { timestamp: 400, isOnActivePath: true, isActiveLeaf: true }),
			],
		};

		const layout = layoutCompactTree(snapshot);
		expect(layout.rowCount).toBe(4);
		expect(layout.laneCount).toBe(2);

		const t1 = layout.nodeMap.get("t1")!;
		const alt = layout.nodeMap.get("alt")!;
		const t2 = layout.nodeMap.get("t2")!;
		const t3 = layout.nodeMap.get("t3")!;

		expect(t1.lane).toBe(0);
		expect(t2.lane).toBe(0);
		expect(t3.lane).toBe(0);
		expect(alt.lane).toBe(1);
		expect(t1.index).toBeLessThan(alt.index);
		expect(t1.index).toBeLessThan(t2.index);
		expect(t2.index).toBeLessThan(t3.index);
		expect(layout.edges.find((e) => e.toId === "t2")?.isActive).toBe(true);
		expect(layout.edges.find((e) => e.toId === "alt")?.isActive).toBe(false);
	});

	it("reuses lane 1 for sequential non-overlapping branches", () => {
		const snapshot: SessionTreeSnapshot = {
			sessionId: "s1",
			activeLeafId: "t4",
			rootIds: ["t1"],
			branchCount: 3,
			nodes: [
				makeNode("t1", null, ["b1", "t2"], { timestamp: 100, isOnActivePath: true }),
				makeNode("b1", "t1", [], { timestamp: 150 }),
				makeNode("t2", "t1", ["t3"], { timestamp: 200, isOnActivePath: true }),
				makeNode("t3", "t2", ["b2", "t4"], { timestamp: 300, isOnActivePath: true }),
				makeNode("b2", "t3", [], { timestamp: 350 }),
				makeNode("t4", "t3", [], { timestamp: 400, isOnActivePath: true, isActiveLeaf: true }),
			],
		};

		const layout = layoutCompactTree(snapshot);
		expect(layout.laneCount).toBe(2);
		expect(layout.nodeMap.get("b1")!.lane).toBe(1);
		expect(layout.nodeMap.get("b2")!.lane).toBe(1);
	});

	it("assigns distinct lanes to overlapping parallel branches", () => {
		const snapshot: SessionTreeSnapshot = {
			sessionId: "s1",
			activeLeafId: "t3",
			rootIds: ["t1"],
			branchCount: 3,
			nodes: [
				makeNode("t1", null, ["b1a", "b2a", "t2"], { timestamp: 100, isOnActivePath: true }),
				makeNode("b1a", "t1", ["b1b"], { timestamp: 150 }),
				makeNode("b2a", "t1", ["b2b"], { timestamp: 160 }),
				makeNode("t2", "t1", ["t3"], { timestamp: 200, isOnActivePath: true }),
				makeNode("b1b", "b1a", [], { timestamp: 250 }),
				makeNode("b2b", "b2a", [], { timestamp: 260 }),
				makeNode("t3", "t2", [], { timestamp: 300, isOnActivePath: true, isActiveLeaf: true }),
			],
		};

		const layout = layoutCompactTree(snapshot);
		expect(layout.laneCount).toBe(3);
		expect(layout.nodeMap.get("b1a")!.lane).toBe(1);
		expect(layout.nodeMap.get("b1b")!.lane).toBe(1);
		expect(layout.nodeMap.get("b2a")!.lane).toBe(2);
		expect(layout.nodeMap.get("b2b")!.lane).toBe(2);
	});

	it("handles multiple roots without cycles or lane collisions", () => {
		const snapshot: SessionTreeSnapshot = {
			sessionId: "s1",
			activeLeafId: "r2",
			rootIds: ["r1", "r2"],
			branchCount: 2,
			nodes: [
				makeNode("r1", null, ["c1"], { timestamp: 100 }),
				makeNode("c1", "r1", [], { timestamp: 200 }),
				makeNode("r2", null, [], { timestamp: 300, isOnActivePath: true, isActiveLeaf: true }),
			],
		};

		const layout = layoutCompactTree(snapshot);
		expect(layout.rowCount).toBe(3);
		expect(layout.nodeMap.get("r2")!.lane).toBe(0);
		expect(layout.nodeMap.get("r1")!.lane).toBe(1);
		expect(layout.nodeMap.get("c1")!.lane).toBe(1);
	});

	it("collapses excess parallel branches into overflowGroups with dense row re-indexing", () => {
		const snapshot: SessionTreeSnapshot = {
			sessionId: "s1",
			activeLeafId: "t2",
			rootIds: ["t1"],
			branchCount: 3,
			nodes: [
				makeNode("t1", null, ["b1a", "b2a", "t2"], { timestamp: 100, isOnActivePath: true }),
				makeNode("b1a", "t1", ["b1b"], { timestamp: 150 }),
				makeNode("b2a", "t1", ["b2b"], { timestamp: 160, label: "alt" }),
				makeNode("t2", "t1", [], { timestamp: 200, isOnActivePath: true, isActiveLeaf: true }),
				makeNode("b1b", "b1a", [], { timestamp: 250 }),
				makeNode("b2b", "b2a", [], { timestamp: 260, isError: true }),
			],
		};

		const layout = layoutCompactTree(snapshot, { maxLanes: 2 });
		expect(layout.laneCount).toBe(2);
		expect(layout.rowCount).toBe(4);
		expect(layout.nodes.map((n) => n.index)).toEqual([0, 1, 2, 3]);
		expect(layout.nodeMap.has("b2a")).toBe(false);
		expect(layout.nodeMap.has("b2b")).toBe(false);
		expect(layout.overflowGroups).toHaveLength(1);

		const group = layout.overflowGroups[0]!;
		expect(group.parentId).toBe("t1");
		expect(group.parentIndex).toBe(0);
		expect(group.parentLane).toBe(0);
		expect(group.branches).toHaveLength(1);
		expect(group.branches[0]).toMatchObject({
			nodeCount: 2,
			hasError: true,
			label: "alt",
		});
		expect(group.branches[0]!.headNode.id).toBe("b2a");
	});

	it("prioritizes the selected branch into visible lanes when maxLanes is limited", () => {
		const snapshot: SessionTreeSnapshot = {
			sessionId: "s1",
			activeLeafId: "t2",
			rootIds: ["t1"],
			branchCount: 3,
			nodes: [
				makeNode("t1", null, ["b1", "b2a", "t2"], { timestamp: 100, isOnActivePath: true }),
				makeNode("b1", "t1", [], { timestamp: 150 }),
				makeNode("b2a", "t1", ["b2b"], { timestamp: 160 }),
				makeNode("t2", "t1", [], { timestamp: 200, isOnActivePath: true, isActiveLeaf: true }),
				makeNode("b2b", "b2a", [], { timestamp: 260 }),
			],
		};

		const layout = layoutCompactTree(snapshot, { maxLanes: 2, selectedNodeId: "b2b" });
		expect(layout.nodeMap.get("b2a")?.lane).toBe(1);
		expect(layout.nodeMap.get("b2b")?.lane).toBe(1);
		expect(layout.nodeMap.has("b1")).toBe(false);
		expect(layout.overflowGroups).toHaveLength(1);
		expect(layout.overflowGroups[0]!.branches.map((b) => b.headNode.id)).toEqual(["b1"]);
	});
});
