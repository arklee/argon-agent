import type { SessionTreeNode, SessionTreeSnapshot } from "@argon/shared";
import { describe, expect, it } from "vitest";
import {
	ancestorIdsOf,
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
