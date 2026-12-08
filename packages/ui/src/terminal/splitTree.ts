export type SplitDirection = "horizontal" | "vertical";

export interface PaneLeaf {
  type: "leaf";
  terminalId: string;
}

export interface PaneSplit {
  type: "split";
  id: string;
  direction: SplitDirection;
  first: PaneNode;
  second: PaneNode;
}

export type PaneNode = PaneLeaf | PaneSplit;

export function createLeaf(terminalId: string): PaneLeaf {
  return { type: "leaf", terminalId };
}

export function splitPane(
  root: PaneNode | null,
  targetTerminalId: string | null,
  direction: SplitDirection,
  newTerminalId: string,
  splitId: string
): PaneNode {
  if (!root) {
    return createLeaf(newTerminalId);
  }
  const leaves = collectLeafIds(root);
  if (leaves.includes(newTerminalId)) {
    return root;
  }
  const effectiveTarget =
    targetTerminalId && leaves.includes(targetTerminalId) ? targetTerminalId : (leaves[0] ?? null);
  if (!effectiveTarget) {
    return createLeaf(newTerminalId);
  }
  return splitPaneRecursive(root, effectiveTarget, direction, newTerminalId, splitId);
}

function splitPaneRecursive(
  node: PaneNode,
  targetTerminalId: string,
  direction: SplitDirection,
  newTerminalId: string,
  splitId: string
): PaneNode {
  if (node.type === "leaf") {
    if (node.terminalId === targetTerminalId) {
      return {
        type: "split",
        id: splitId,
        direction,
        first: node,
        second: createLeaf(newTerminalId),
      };
    }
    return node;
  }
  return {
    ...node,
    first: splitPaneRecursive(node.first, targetTerminalId, direction, newTerminalId, splitId),
    second: splitPaneRecursive(node.second, targetTerminalId, direction, newTerminalId, splitId),
  };
}

/**
 * Removes `targetTerminalId` from the split tree and promotes the surviving sibling
 * whenever a split loses one of its two children.
 */
export function closePane(root: PaneNode | null, targetTerminalId: string): PaneNode | null {
  if (!root) return null;
  if (root.type === "leaf") {
    return root.terminalId === targetTerminalId ? null : root;
  }
  const nextFirst = closePane(root.first, targetTerminalId);
  const nextSecond = closePane(root.second, targetTerminalId);
  if (!nextFirst && !nextSecond) return null;
  if (!nextFirst) return nextSecond;
  if (!nextSecond) return nextFirst;
  return { ...root, first: nextFirst, second: nextSecond };
}

export function collectLeafIds(root: PaneNode | null): string[] {
  if (!root) return [];
  if (root.type === "leaf") return [root.terminalId];
  return [...collectLeafIds(root.first), ...collectLeafIds(root.second)];
}
