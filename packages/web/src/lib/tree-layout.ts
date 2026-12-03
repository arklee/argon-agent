import type { SessionTreeNode, SessionTreeSnapshot } from "@argon/shared";

export const TREE_TURN_WIDTH = 220;
export const TREE_TURN_COMPACT_HEIGHT = 68;
export const TREE_STEP_ROW_HEIGHT = 28;
export const TREE_STEP_LIST_PADDING = 10;
export const TREE_MILESTONE_WIDTH = 188;
export const TREE_MILESTONE_HEIGHT = 34;
export const TREE_H_GAP = 28;
export const TREE_V_GAP = 44;

export const TREE_RAIL_STEP_GAP = 28;
export const TREE_RAIL_LANE_GAP = 14;
export const TREE_RAIL_PADDING = 14;
export const TREE_RAIL_BADGE_RESERVE = 28;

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

export interface CompactLayoutNode {
	node: SessionTreeNode;
	index: number;
	lane: number;
}

export interface CompactLayoutEdge {
	id: string;
	fromId: string;
	toId: string;
	fromIndex: number;
	fromLane: number;
	toIndex: number;
	toLane: number;
	isActive: boolean;
}

export interface CompactTreeOptions {
	maxLanes?: number;
	selectedNodeId?: string;
}

export interface CompactOverflowBranch {
	headNode: SessionTreeNode;
	nodeCount: number;
	hasError: boolean;
	label?: string;
}

export interface CompactOverflowGroup {
	parentId: string;
	parentIndex: number;
	parentLane: number;
	branches: CompactOverflowBranch[];
}

export interface CompactTreeLayout {
	nodes: CompactLayoutNode[];
	nodeMap: Map<string, CompactLayoutNode>;
	edges: CompactLayoutEdge[];
	overflowGroups: CompactOverflowGroup[];
	rowCount: number;
	laneCount: number;
}

/**
 * Compact Git-graph layout: pins the active path to lane 0, orders nodes topologically
 * by timestamp, and packs non-active branch chains into reusable lanes >= 1.
 * When `maxLanes` is set, excess branches collapse into `overflowGroups` on their parent.
 */
export function layoutCompactTree(snapshot: SessionTreeSnapshot, options?: CompactTreeOptions): CompactTreeLayout {
	const rawById = new Map<string, SessionTreeNode>();
	const origIndex = new Map<string, number>();
	snapshot.nodes.forEach((node, idx) => {
		rawById.set(node.id, node);
		origIndex.set(node.id, idx);
	});

	// Collect reachable nodes and cycle-free directed edges from rootIds.
	const reachable = new Set<string>();
	const childrenMap = new Map<string, string[]>();
	const inDegree = new Map<string, number>();

	const visitStack = new Set<string>();
	const collect = (nodeId: string) => {
		if (reachable.has(nodeId) || visitStack.has(nodeId)) return;
		const node = rawById.get(nodeId);
		if (!node) return;
		reachable.add(nodeId);
		visitStack.add(nodeId);
		if (!inDegree.has(nodeId)) inDegree.set(nodeId, 0);
		const validChildren: string[] = [];
		const seenChildren = new Set<string>();
		for (const childId of node.childIds) {
			if (seenChildren.has(childId) || visitStack.has(childId) || !rawById.has(childId)) continue;
			seenChildren.add(childId);
			validChildren.push(childId);
			inDegree.set(childId, (inDegree.get(childId) ?? 0) + 1);
			collect(childId);
		}
		childrenMap.set(nodeId, validChildren);
		visitStack.delete(nodeId);
	};

	for (const rootId of snapshot.rootIds) {
		collect(rootId);
	}

	if (reachable.size === 0) {
		return { nodes: [], nodeMap: new Map(), edges: [], overflowGroups: [], rowCount: 0, laneCount: 0 };
	}

	// Kahn's topological sort prioritizing earliest timestamp, active path, then snapshot order.
	const ready: string[] = [];
	for (const id of reachable) {
		if ((inDegree.get(id) ?? 0) === 0) ready.push(id);
	}

	const compareIds = (aId: string, bId: string): number => {
		const a = rawById.get(aId)!;
		const b = rawById.get(bId)!;
		if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
		if (a.isOnActivePath !== b.isOnActivePath) return a.isOnActivePath ? -1 : 1;
		return (origIndex.get(aId) ?? 0) - (origIndex.get(bId) ?? 0);
	};

	const orderedNodes: SessionTreeNode[] = [];
	const indexMap = new Map<string, number>();

	while (ready.length > 0) {
		ready.sort(compareIds);
		const nextId = ready.shift()!;
		const node = rawById.get(nextId)!;
		indexMap.set(nextId, orderedNodes.length);
		orderedNodes.push(node);

		for (const childId of childrenMap.get(nextId) ?? []) {
			const deg = (inDegree.get(childId) ?? 0) - 1;
			inDegree.set(childId, deg);
			if (deg === 0) ready.push(childId);
		}
	}

	const selectedAncestors = options?.selectedNodeId
		? ancestorIdsOf(snapshot, options.selectedNodeId)
		: new Set<string>();

	// Assign lanes: active path stays on lane 0; non-active nodes form branch chains that reuse lanes >= 1.
	const laneMap = new Map<string, number>();
	const assigned = new Set<string>();
	for (const node of orderedNodes) {
		if (node.isOnActivePath) {
			laneMap.set(node.id, 0);
			assigned.add(node.id);
		}
	}

	interface BranchChain {
		nodeIds: string[];
		startRow: number;
		endRow: number;
		firstRow: number;
		hasSelected: boolean;
	}

	const chains: BranchChain[] = [];
	for (const node of orderedNodes) {
		if (assigned.has(node.id)) continue;
		const chainIds: string[] = [];
		let currId: string | undefined = node.id;
		while (currId && !assigned.has(currId)) {
			assigned.add(currId);
			chainIds.push(currId);
			const nextChildIds: string[] = (childrenMap.get(currId) ?? []).filter((cid) => !assigned.has(cid));
			if (nextChildIds.length === 0) break;
			nextChildIds.sort((aId, bId) => {
				const a = rawById.get(aId)!;
				const b = rawById.get(bId)!;
				if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
				return (indexMap.get(aId) ?? 0) - (indexMap.get(bId) ?? 0);
			});
			currId = nextChildIds[0];
		}

		const firstId = chainIds[0]!;
		const lastId = chainIds[chainIds.length - 1]!;
		const firstRow = indexMap.get(firstId)!;
		const lastRow = indexMap.get(lastId)!;
		const parentId = rawById.get(firstId)?.parentId;
		const parentRow = parentId !== null && parentId !== undefined ? indexMap.get(parentId) : undefined;
		const startRow = parentRow !== undefined ? parentRow : firstRow;
		const hasSelected = chainIds.some((id) => selectedAncestors.has(id));
		chains.push({ nodeIds: chainIds, startRow, endRow: lastRow, firstRow, hasSelected });
	}

	// Prioritize chains along the currently selected branch, then chronological start row.
	chains.sort((a, b) => {
		if (a.hasSelected !== b.hasSelected) return a.hasSelected ? -1 : 1;
		if (a.startRow !== b.startRow) return a.startRow - b.startRow;
		return a.firstRow - b.firstRow;
	});

	const laneIntervals: Array<Array<[number, number]>> = [];
	const hiddenIds = new Set<string>();
	const laneLimit = options?.maxLanes !== undefined ? Math.max(1, options.maxLanes) : Number.POSITIVE_INFINITY;

	const markSubtreeHidden = (seedIds: string[]) => {
		const queue = [...seedIds];
		while (queue.length > 0) {
			const id = queue.shift()!;
			if (hiddenIds.has(id)) continue;
			hiddenIds.add(id);
			for (const cid of childrenMap.get(id) ?? []) {
				if (!hiddenIds.has(cid)) queue.push(cid);
			}
		}
	};

	const fitsInLane = (lane: number, start: number, end: number): boolean => {
		const intervals = laneIntervals[lane];
		if (!intervals) return true;
		for (const [s, e] of intervals) {
			if (!(e < start || end < s)) return false;
		}
		return true;
	};

	for (const chain of chains) {
		if (hiddenIds.has(chain.nodeIds[0]!)) continue;
		let chosenLane = -1;
		let lane = 1;
		while (lane < laneLimit) {
			if (fitsInLane(lane, chain.startRow, chain.endRow)) {
				chosenLane = lane;
				break;
			}
			lane += 1;
		}
		if (chosenLane === -1) {
			markSubtreeHidden(chain.nodeIds);
			continue;
		}
		const intervals = laneIntervals[chosenLane] ?? [];
		intervals.push([chain.startRow, chain.endRow]);
		laneIntervals[chosenLane] = intervals;
		for (const id of chain.nodeIds) {
			laneMap.set(id, chosenLane);
		}
	}

	// Densely re-index visible nodes so hidden branches leave no blank gaps.
	const visibleNodes = orderedNodes.filter((n) => !hiddenIds.has(n.id));
	const layoutNodes: CompactLayoutNode[] = [];
	const nodeMap = new Map<string, CompactLayoutNode>();
	let maxVisibleLane = 0;

	visibleNodes.forEach((node, denseIndex) => {
		const lane = laneMap.get(node.id) ?? 0;
		if (lane > maxVisibleLane) maxVisibleLane = lane;
		const item: CompactLayoutNode = {
			node,
			index: denseIndex,
			lane,
		};
		layoutNodes.push(item);
		nodeMap.set(node.id, item);
	});

	const edges: CompactLayoutEdge[] = [];
	for (const node of visibleNodes) {
		const fromItem = nodeMap.get(node.id)!;
		for (const childId of childrenMap.get(node.id) ?? []) {
			const toItem = nodeMap.get(childId);
			if (!toItem) continue;
			edges.push({
				id: `${node.id}->${childId}`,
				fromId: node.id,
				toId: childId,
				fromIndex: fromItem.index,
				fromLane: fromItem.lane,
				toIndex: toItem.index,
				toLane: toItem.lane,
				isActive: node.isOnActivePath && toItem.node.isOnActivePath,
			});
		}
	}

	const summarizeHiddenBranch = (headId: string): CompactOverflowBranch | undefined => {
		const headNode = rawById.get(headId);
		if (!headNode) return undefined;
		let nodeCount = 0;
		let hasError = false;
		let label: string | undefined = headNode.label;
		const seen = new Set<string>();
		const queue = [headId];
		while (queue.length > 0) {
			const id = queue.shift()!;
			if (seen.has(id)) continue;
			seen.add(id);
			const current = rawById.get(id);
			if (!current) continue;
			nodeCount += 1;
			if (current.isError) hasError = true;
			if (!label && current.label) label = current.label;
			for (const cid of childrenMap.get(id) ?? []) {
				if (hiddenIds.has(cid) && !seen.has(cid)) queue.push(cid);
			}
		}
		return { headNode, nodeCount, hasError, label };
	};

	const overflowGroups: CompactOverflowGroup[] = [];
	const groupByParentId = new Map<string, CompactOverflowGroup>();

	for (const node of visibleNodes) {
		const parentItem = nodeMap.get(node.id)!;
		const branches: CompactOverflowBranch[] = [];
		for (const childId of childrenMap.get(node.id) ?? []) {
			if (!hiddenIds.has(childId)) continue;
			const summary = summarizeHiddenBranch(childId);
			if (summary) branches.push(summary);
		}
		if (branches.length > 0) {
			const group: CompactOverflowGroup = {
				parentId: node.id,
				parentIndex: parentItem.index,
				parentLane: parentItem.lane,
				branches,
			};
			overflowGroups.push(group);
			groupByParentId.set(node.id, group);
		}
	}

	// Attach any hidden extra roots (multiple roots with no parent) to the first visible node.
	const firstVisible = layoutNodes[0];
	if (firstVisible) {
		for (const rootId of snapshot.rootIds) {
			if (!hiddenIds.has(rootId)) continue;
			const summary = summarizeHiddenBranch(rootId);
			if (!summary) continue;
			let group = groupByParentId.get(firstVisible.node.id);
			if (!group) {
				group = {
					parentId: firstVisible.node.id,
					parentIndex: firstVisible.index,
					parentLane: firstVisible.lane,
					branches: [],
				};
				overflowGroups.push(group);
				groupByParentId.set(firstVisible.node.id, group);
			}
			group.branches.push(summary);
		}
	}

	return {
		nodes: layoutNodes,
		nodeMap,
		edges,
		overflowGroups,
		rowCount: visibleNodes.length,
		laneCount: maxVisibleLane + 1,
	};
}
