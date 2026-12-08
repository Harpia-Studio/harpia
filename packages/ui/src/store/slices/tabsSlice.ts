import { create } from "zustand";

export type WorkspaceTabKind =
  | "chat"
  | "terminal"
  | "editor"
  | "diff"
  | "browser"
  | "emulator"
  | "overview";

export interface WorkspaceTabItem {
  id: string;
  kind: WorkspaceTabKind;
  title: string;
  pinned?: boolean;
  accentColor?: string | null;
  resourceId?: string | null;
}

export interface TabGroupNode {
  type: "group";
  groupId: string;
  tabs: WorkspaceTabItem[];
  activeTabId: string | null;
}

export interface TabSplitNode {
  type: "split";
  splitId: string;
  direction: "horizontal" | "vertical";
  ratio: number;
  first: TabLayoutNode;
  second: TabLayoutNode;
}

export type TabLayoutNode = TabGroupNode | TabSplitNode;

export interface WorkspaceTabsState {
  root: TabLayoutNode;
  focusedGroupId: string;
  mruTabIds: string[];
}

let tabSeq = 1;
function nextTabId(prefix: string): string {
  tabSeq += 1;
  return `${prefix}-${tabSeq}`;
}

export function createDefaultWorkspaceTabs(): WorkspaceTabsState {
  const groupId = "group-main";
  const initialTabs: WorkspaceTabItem[] = [
    { id: "tab-chat", kind: "chat", title: "Native Chat", pinned: true },
    { id: "tab-terminal", kind: "terminal", title: "Terminal" },
    { id: "tab-editor", kind: "editor", title: "Code & Diff" },
    { id: "tab-overview", kind: "overview", title: "Overview" },
  ];
  return {
    root: {
      type: "group",
      groupId,
      tabs: initialTabs,
      activeTabId: "tab-chat",
    },
    focusedGroupId: groupId,
    mruTabIds: ["tab-chat", "tab-terminal", "tab-editor", "tab-overview"],
  };
}

function updateGroupInTree(
  node: TabLayoutNode,
  groupId: string,
  updater: (group: TabGroupNode) => TabGroupNode
): TabLayoutNode {
  if (node.type === "group") {
    return node.groupId === groupId ? updater(node) : node;
  }
  return {
    ...node,
    first: updateGroupInTree(node.first, groupId, updater),
    second: updateGroupInTree(node.second, groupId, updater),
  };
}

function splitGroupInTree(
  node: TabLayoutNode,
  groupId: string,
  direction: "horizontal" | "vertical",
  newGroup: TabGroupNode
): TabLayoutNode {
  if (node.type === "group") {
    if (node.groupId !== groupId) return node;
    return {
      type: "split",
      splitId: nextTabId("split"),
      direction,
      ratio: 0.5,
      first: node,
      second: newGroup,
    };
  }
  return {
    ...node,
    first: splitGroupInTree(node.first, groupId, direction, newGroup),
    second: splitGroupInTree(node.second, groupId, direction, newGroup),
  };
}

function pruneEmptyGroups(node: TabLayoutNode): TabLayoutNode | null {
  if (node.type === "group") {
    return node.tabs.length > 0 ? node : null;
  }
  const first = pruneEmptyGroups(node.first);
  const second = pruneEmptyGroups(node.second);
  if (!first && !second) return null;
  if (!first) return second;
  if (!second) return first;
  return { ...node, first, second };
}

function firstGroupId(node: TabLayoutNode): string {
  return node.type === "group" ? node.groupId : firstGroupId(node.first);
}

export interface TabsStoreState {
  byWorkspace: Record<string, WorkspaceTabsState>;
  ensureWorkspaceTabs: (workspaceId: string) => WorkspaceTabsState;
  openTab: (
    workspaceId: string,
    kind: WorkspaceTabKind,
    title: string,
    options?: { groupId?: string; resourceId?: string | null; reuseExisting?: boolean }
  ) => string;
  selectTab: (workspaceId: string, groupId: string, tabId: string) => void;
  closeTab: (workspaceId: string, groupId: string, tabId: string) => void;
  togglePinTab: (workspaceId: string, groupId: string, tabId: string) => void;
  splitGroup: (
    workspaceId: string,
    groupId: string,
    direction: "horizontal" | "vertical",
    initialKind?: WorkspaceTabKind,
    initialTitle?: string
  ) => void;
  setSplitRatio: (workspaceId: string, splitId: string, ratio: number) => void;
  focusGroup: (workspaceId: string, groupId: string) => void;
  cycleRecentTab: (workspaceId: string, reverse?: boolean) => void;
}

function updateSplitRatioInTree(
  node: TabLayoutNode,
  splitId: string,
  ratio: number
): TabLayoutNode {
  if (node.type === "group") return node;
  if (node.splitId === splitId) {
    return { ...node, ratio: Math.max(0.18, Math.min(0.82, ratio)) };
  }
  return {
    ...node,
    first: updateSplitRatioInTree(node.first, splitId, ratio),
    second: updateSplitRatioInTree(node.second, splitId, ratio),
  };
}

function findGroupContainingTab(node: TabLayoutNode, tabId: string): string | null {
  if (node.type === "group") {
    return node.tabs.some((t) => t.id === tabId) ? node.groupId : null;
  }
  return findGroupContainingTab(node.first, tabId) ?? findGroupContainingTab(node.second, tabId);
}

export const useTabsStore = create<TabsStoreState>((set, get) => ({
  byWorkspace: {},

  ensureWorkspaceTabs: (workspaceId) => {
    const existing = get().byWorkspace[workspaceId];
    if (existing) return existing;
    const created = createDefaultWorkspaceTabs();
    set((s) => ({
      byWorkspace: { ...s.byWorkspace, [workspaceId]: created },
    }));
    return created;
  },

  openTab: (workspaceId, kind, title, options) => {
    const current = get().byWorkspace[workspaceId] ?? createDefaultWorkspaceTabs();
    const targetGroupId = options?.groupId ?? current.focusedGroupId;
    const id = nextTabId(`tab-${kind}`);

    let reusedId: string | null = null;
    if (options?.reuseExisting) {
      const findExisting = (node: TabLayoutNode): { groupId: string; tabId: string } | null => {
        if (node.type === "group") {
          const hit = node.tabs.find(
            (t) => t.kind === kind && (options.resourceId ?? null) === (t.resourceId ?? null)
          );
          return hit ? { groupId: node.groupId, tabId: hit.id } : null;
        }
        return findExisting(node.first) ?? findExisting(node.second);
      };
      const found = findExisting(current.root);
      if (found) {
        reusedId = found.tabId;
        get().selectTab(workspaceId, found.groupId, found.tabId);
        return reusedId;
      }
    }

    const nextRoot = updateGroupInTree(current.root, targetGroupId, (g) => ({
      ...g,
      tabs: [...g.tabs, { id, kind, title, resourceId: options?.resourceId ?? null }],
      activeTabId: id,
    }));
    const nextMru = [id, ...current.mruTabIds.filter((t) => t !== id)];
    set((s) => ({
      byWorkspace: {
        ...s.byWorkspace,
        [workspaceId]: {
          root: nextRoot,
          focusedGroupId: targetGroupId,
          mruTabIds: nextMru,
        },
      },
    }));
    return id;
  },

  selectTab: (workspaceId, groupId, tabId) => {
    const current = get().byWorkspace[workspaceId] ?? createDefaultWorkspaceTabs();
    const nextRoot = updateGroupInTree(current.root, groupId, (g) => ({
      ...g,
      activeTabId: tabId,
    }));
    const nextMru = [tabId, ...current.mruTabIds.filter((t) => t !== tabId)];
    set((s) => ({
      byWorkspace: {
        ...s.byWorkspace,
        [workspaceId]: {
          root: nextRoot,
          focusedGroupId: groupId,
          mruTabIds: nextMru,
        },
      },
    }));
  },

  closeTab: (workspaceId, groupId, tabId) => {
    const current = get().byWorkspace[workspaceId];
    if (!current) return;
    const updated = updateGroupInTree(current.root, groupId, (g) => {
      const idx = g.tabs.findIndex((t) => t.id === tabId);
      if (idx === -1) return g;
      const nextTabs = g.tabs.filter((t) => t.id !== tabId);
      let nextActive = g.activeTabId;
      if (g.activeTabId === tabId) {
        nextActive = nextTabs[Math.min(idx, nextTabs.length - 1)]?.id ?? null;
      }
      return { ...g, tabs: nextTabs, activeTabId: nextActive };
    });
    const pruned = pruneEmptyGroups(updated) ?? createDefaultWorkspaceTabs().root;
    const nextFocused = firstGroupId(pruned);
    set((s) => ({
      byWorkspace: {
        ...s.byWorkspace,
        [workspaceId]: {
          root: pruned,
          focusedGroupId: nextFocused,
          mruTabIds: current.mruTabIds.filter((t) => t !== tabId),
        },
      },
    }));
  },

  togglePinTab: (workspaceId, groupId, tabId) => {
    const current = get().byWorkspace[workspaceId];
    if (!current) return;
    const nextRoot = updateGroupInTree(current.root, groupId, (g) => ({
      ...g,
      tabs: g.tabs.map((t) => (t.id === tabId ? { ...t, pinned: !t.pinned } : t)),
    }));
    set((s) => ({
      byWorkspace: {
        ...s.byWorkspace,
        [workspaceId]: { ...current, root: nextRoot },
      },
    }));
  },

  splitGroup: (
    workspaceId,
    groupId,
    direction,
    initialKind = "terminal",
    initialTitle = "Terminal"
  ) => {
    const current = get().byWorkspace[workspaceId] ?? createDefaultWorkspaceTabs();
    const newGroupId = nextTabId("group");
    const newTabId = nextTabId(`tab-${initialKind}`);
    const newGroup: TabGroupNode = {
      type: "group",
      groupId: newGroupId,
      tabs: [{ id: newTabId, kind: initialKind, title: initialTitle }],
      activeTabId: newTabId,
    };
    const nextRoot = splitGroupInTree(current.root, groupId, direction, newGroup);
    set((s) => ({
      byWorkspace: {
        ...s.byWorkspace,
        [workspaceId]: {
          root: nextRoot,
          focusedGroupId: newGroupId,
          mruTabIds: [newTabId, ...current.mruTabIds],
        },
      },
    }));
  },

  setSplitRatio: (workspaceId, splitId, ratio) => {
    const current = get().byWorkspace[workspaceId];
    if (!current) return;
    set((s) => ({
      byWorkspace: {
        ...s.byWorkspace,
        [workspaceId]: {
          ...current,
          root: updateSplitRatioInTree(current.root, splitId, ratio),
        },
      },
    }));
  },

  focusGroup: (workspaceId, groupId) => {
    const current = get().byWorkspace[workspaceId];
    if (!current) return;
    set((s) => ({
      byWorkspace: {
        ...s.byWorkspace,
        [workspaceId]: { ...current, focusedGroupId: groupId },
      },
    }));
  },

  cycleRecentTab: (workspaceId, reverse = false) => {
    const current = get().byWorkspace[workspaceId];
    if (!current || current.mruTabIds.length < 2) return;
    const nextTabId = reverse
      ? current.mruTabIds[current.mruTabIds.length - 1]
      : current.mruTabIds[1];
    if (!nextTabId) return;
    const groupId = findGroupContainingTab(current.root, nextTabId);
    if (groupId) {
      get().selectTab(workspaceId, groupId, nextTabId);
    }
  },
}));
