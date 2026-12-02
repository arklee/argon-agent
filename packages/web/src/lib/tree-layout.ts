import type { SessionTreeNode, SessionTreeSnapshot } from "@argon/shared";

export const TREE_TURN_WIDTH = 220;
export const TREE_TURN_COMPACT_HEIGHT = 68;
export const TREE_STEP_ROW_HEIGHT = 28;
export const TREE_STEP_LIST_PADDING = 10;
export const TREE_MILESTONE_WIDTH = 188;
export const TREE_MILESTONE_HEIGHT = 34;
export const TREE_H_GAP = 28;
export const TREE_V_GAP = 44;

export interface LayoutNode {
	node: SessionTreeNode;
	x: number;
	y: number;
	width: number;
	height: number;
	expanded: boolean;
}

export interface LayoutEdge {
	id: string;
	fromId: string;
	toId: string;
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	path: string;
	isActive: boolean;
}

export interface TreeLayout {
	nodes: LayoutNode[];
	nodeMap: Map<string, LayoutNode>;
	edges: LayoutEdge[];
	width: number;
	height: number;
}

export function nodeDimensions(
	node: SessionTreeNode,
	expandedNodeIds: ReadonlySet<string>,
): { width: number; height: number; expanded: boolean } {
	if (node.kind === "compaction" || node.kind === "branch_summary") {
		return { width: TREE_MILESTONE_WIDTH, height: TREE_MILESTONE_HEIGHT, expanded: false };
	}
	const expanded = node.steps.length > 1 && expandedNodeIds.has(node.id);
	const height = expanded
		? TREE_TURN_COMPACT_HEIGHT + node.steps.length * TREE_STEP_ROW_HEIGHT + TREE_STEP_LIST_PADDING
		: TREE_TURN_COMPACT_HEIGHT;
	return { width: TREE_TURN_WIDTH, height, expanded };
}

interface SubtreeMeasure {
	node: SessionTreeNode;
	width: number;
	height: number;
	expanded: boolean;
	subtreeWidth: number;
	childrenSpan: number;
	children: SubtreeMeasure[];
}

export function layoutSessionTree(
	snapshot: SessionTreeSnapshot,
	expandedNodeIds: ReadonlySet<string> = new Set(),
): TreeLayout {
	const rawById = new Map<string, SessionTreeNode>();
	for (const node of snapshot.nodes) rawById.set(node.id, node);

	const visiting = new Set<string>();
	const measure = (nodeId: string): SubtreeMeasure | undefined => {
		if (visiting.has(nodeId)) return undefined;
		const node = rawById.get(nodeId);
		if (!node) return undefined;
		visiting.add(nodeId);
		const dims = nodeDimensions(node, expandedNodeIds);
		const children: SubtreeMeasure[] = [];
		for (const childId of node.childIds) {
			const child = measure(childId);
			if (child) children.push(child);
		}
		visiting.delete(nodeId);
		const childrenSpan =
			children.length > 0
				? children.reduce((sum, c) => sum + c.subtreeWidth, 0) + (children.length - 1) * TREE_H_GAP
				: 0;
		return {
			node,
			...dims,
			subtreeWidth: Math.max(dims.width, childrenSpan),
			childrenSpan,
			children,
		};
	};

	const rootMeasures: SubtreeMeasure[] = [];
	for (const rootId of snapshot.rootIds) {
		const m = measure(rootId);
		if (m) rootMeasures.push(m);
	}

	const layoutNodes: LayoutNode[] = [];
	const nodeMap = new Map<string, LayoutNode>();
	const edges: LayoutEdge[] = [];

	let maxX = 0;
	let maxY = 0;

	const place = (m: SubtreeMeasure, leftX: number, topY: number): LayoutNode => {
		const x = leftX + (m.subtreeWidth - m.width) / 2;
		const y = topY;
		const item: LayoutNode = {
			node: m.node,
			x,
			y,
			width: m.width,
			height: m.height,
			expanded: m.expanded,
		};
		layoutNodes.push(item);
		nodeMap.set(m.node.id, item);
		maxX = Math.max(maxX, x + m.width);
		maxY = Math.max(maxY, y + m.height);

		if (m.children.length > 0) {
			let childLeft = leftX + (m.subtreeWidth - m.childrenSpan) / 2;
			const childY = topY + m.height + TREE_V_GAP;
			for (const child of m.children) {
				const placedChild = place(child, childLeft, childY);
				const x1 = x + m.width / 2;
				const y1 = y + m.height;
				const x2 = placedChild.x + placedChild.width / 2;
				const y2 = placedChild.y;
				const midY = (y1 + y2) / 2;
				edges.push({
					id: `${m.node.id}->${placedChild.node.id}`,
					fromId: m.node.id,
					toId: placedChild.node.id,
					x1,
					y1,
					x2,
					y2,
					path: `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`,
					isActive: m.node.isOnActivePath && placedChild.node.isOnActivePath,
				});
				childLeft += child.subtreeWidth + TREE_H_GAP;
			}
		}

		return item;
	};

	let rootLeft = 0;
	for (const root of rootMeasures) {
		place(root, rootLeft, 0);
		rootLeft += root.subtreeWidth + TREE_H_GAP;
	}

	return {
		nodes: layoutNodes,
		nodeMap,
		edges,
		width: maxX,
		height: maxY,
	};
}

export function ancestorIdsOf(snapshot: SessionTreeSnapshot, nodeId: string | undefined): Set<string> {
	const result = new Set<string>();
	if (!nodeId) return result;
	const byId = new Map(snapshot.nodes.map((n) => [n.id, n]));
	let cursor: string | null | undefined = nodeId;
	while (cursor && !result.has(cursor)) {
		result.add(cursor);
		cursor = byId.get(cursor)?.parentId;
	}
	return result;
}
