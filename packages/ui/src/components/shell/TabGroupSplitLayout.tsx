import React, { useRef, useState } from "react";
import {
  Columns2,
  FileCode2,
  Globe,
  LayoutGrid,
  MessageSquare,
  Pin,
  Plus,
  Rows2,
  Smartphone,
  Terminal,
  X,
} from "lucide-react";
import { Popover } from "../ui";
import {
  useTabsStore,
  type TabGroupNode,
  type TabLayoutNode,
  type WorkspaceTabItem,
  type WorkspaceTabKind,
} from "../../store/slices/tabsSlice";

export interface TabGroupSplitLayoutProps {
  workspaceId: string;
  renderTabContent: (tab: WorkspaceTabItem, groupId: string) => React.ReactNode;
}

const TAB_KIND_META: Record<WorkspaceTabKind, { label: string; icon: React.ReactNode }> = {
  chat: { label: "Native Chat", icon: <MessageSquare className="h-3.5 w-3.5" /> },
  terminal: { label: "Terminal", icon: <Terminal className="h-3.5 w-3.5" /> },
  editor: { label: "Code & Diff", icon: <FileCode2 className="h-3.5 w-3.5" /> },
  diff: { label: "Combined Diff", icon: <FileCode2 className="h-3.5 w-3.5" /> },
  browser: { label: "Browser", icon: <Globe className="h-3.5 w-3.5" /> },
  emulator: { label: "Emulator", icon: <Smartphone className="h-3.5 w-3.5" /> },
  overview: { label: "Overview", icon: <LayoutGrid className="h-3.5 w-3.5" /> },
};

const NEW_TAB_KINDS: WorkspaceTabKind[] = [
  "chat",
  "terminal",
  "editor",
  "browser",
  "emulator",
  "overview",
];

function TabGroupPane({
  workspaceId,
  group,
  isFocused,
  renderTabContent,
}: {
  workspaceId: string;
  group: TabGroupNode;
  isFocused: boolean;
  renderTabContent: (tab: WorkspaceTabItem, groupId: string) => React.ReactNode;
}) {
  const selectTab = useTabsStore((s) => s.selectTab);
  const closeTab = useTabsStore((s) => s.closeTab);
  const openTab = useTabsStore((s) => s.openTab);
  const togglePinTab = useTabsStore((s) => s.togglePinTab);
  const splitGroup = useTabsStore((s) => s.splitGroup);
  const focusGroup = useTabsStore((s) => s.focusGroup);
  const [newTabOpen, setNewTabOpen] = useState(false);

  const activeTab = group.tabs.find((t) => t.id === group.activeTabId) ?? group.tabs[0] ?? null;

  return (
    <section
      onMouseDown={() => {
        if (!isFocused) focusGroup(workspaceId, group.groupId);
      }}
      data-shell-card=""
      className={`flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden ${
        isFocused ? "ring-1 ring-[var(--color-harpia-accent)]/35" : ""
      }`}
    >
      <div className="flex h-[var(--workspace-tab-row-height)] shrink-0 items-center justify-between gap-1 border-b border-[var(--border)] bg-[var(--tab-bar)] px-1.5">
        <div role="tablist" className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto">
          {group.tabs.map((tab) => {
            const active = activeTab?.id === tab.id;
            const meta = TAB_KIND_META[tab.kind];
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={active}
                onClick={() => selectTab(workspaceId, group.groupId, tab.id)}
                className={`group flex h-7 max-w-[180px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs select-none ${
                  active
                    ? "bg-[var(--tab-active)] text-[var(--foreground)] shadow-xs"
                    : "text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
                }`}
              >
                <span className="shrink-0 opacity-80">{meta.icon}</span>
                <span className="truncate">{tab.title}</span>
                <button
                  type="button"
                  title={tab.pinned ? "Unpin tab" : "Pin tab"}
                  onClick={(e) => {
                    e.stopPropagation();
                    togglePinTab(workspaceId, group.groupId, tab.id);
                  }}
                  className={`rounded p-0.5 ${
                    tab.pinned
                      ? "text-[var(--color-harpia-accent)]"
                      : "opacity-0 group-hover:opacity-70 hover:opacity-100"
                  }`}
                >
                  <Pin className="h-2.5 w-2.5" />
                </button>
                {!tab.pinned && group.tabs.length > 1 && (
                  <button
                    type="button"
                    aria-label={`Close ${tab.title}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(workspaceId, group.groupId, tab.id);
                    }}
                    className="rounded p-0.5 opacity-0 group-hover:opacity-70 hover:bg-[var(--muted)] hover:opacity-100"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            );
          })}

          <Popover
            open={newTabOpen}
            onOpenChange={setNewTabOpen}
            align="start"
            className="min-w-[165px] p-1"
            trigger={
              <button
                type="button"
                title="New tab"
                aria-label="New tab"
                onClick={() => setNewTabOpen((v) => !v)}
                className="ml-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            }
          >
            <div className="flex flex-col gap-0.5">
              {NEW_TAB_KINDS.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  onClick={() => {
                    setNewTabOpen(false);
                    openTab(workspaceId, kind, TAB_KIND_META[kind].label, {
                      groupId: group.groupId,
                    });
                  }}
                  className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-[var(--popover-foreground)] hover:bg-[var(--muted)]"
                >
                  {TAB_KIND_META[kind].icon}
                  <span>{TAB_KIND_META[kind].label}</span>
                </button>
              ))}
            </div>
          </Popover>
        </div>

        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            title="Split Right"
            aria-label="Split Right"
            onClick={() => splitGroup(workspaceId, group.groupId, "horizontal", "terminal", "Terminal")}
            className="flex h-6 w-6 items-center justify-center rounded text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
          >
            <Columns2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Split Down"
            aria-label="Split Down"
            onClick={() => splitGroup(workspaceId, group.groupId, "vertical", "editor", "Code & Diff")}
            className="flex h-6 w-6 items-center justify-center rounded text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
          >
            <Rows2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-hidden">
        {activeTab ? (
          renderTabContent(activeTab, group.groupId)
        ) : (
          <div className="flex h-full items-center justify-center p-6 text-xs text-[var(--muted-foreground)]">
            Open a tab from the + button above.
          </div>
        )}
      </div>
    </section>
  );
}

function SplitTreeNode({
  workspaceId,
  node,
  focusedGroupId,
  renderTabContent,
}: {
  workspaceId: string;
  node: TabLayoutNode;
  focusedGroupId: string;
  renderTabContent: (tab: WorkspaceTabItem, groupId: string) => React.ReactNode;
}) {
  const setSplitRatio = useTabsStore((s) => s.setSplitRatio);
  const containerRef = useRef<HTMLDivElement>(null);

  if (node.type === "group") {
    return (
      <TabGroupPane
        workspaceId={workspaceId}
        group={node}
        isFocused={node.groupId === focusedGroupId}
        renderTabContent={renderTabContent}
      />
    );
  }

  const isHorizontal = node.direction === "horizontal";

  const onResizeStart = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const container = containerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);

    const onMove = (ev: PointerEvent) => {
      const ratio = isHorizontal
        ? (ev.clientX - rect.left) / Math.max(1, rect.width)
        : (ev.clientY - rect.top) / Math.max(1, rect.height);
      setSplitRatio(workspaceId, node.splitId, ratio);
    };
    const onUp = () => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
  };

  return (
    <div
      ref={containerRef}
      className={`flex min-h-0 min-w-0 flex-1 gap-1 ${isHorizontal ? "flex-row" : "flex-col"}`}
    >
      <div style={{ flex: node.ratio }} className="flex min-h-0 min-w-0">
        <SplitTreeNode
          workspaceId={workspaceId}
          node={node.first}
          focusedGroupId={focusedGroupId}
          renderTabContent={renderTabContent}
        />
      </div>
      <div
        role="separator"
        aria-orientation={isHorizontal ? "vertical" : "horizontal"}
        onPointerDown={onResizeStart}
        className={`shrink-0 rounded bg-transparent hover:bg-[var(--color-harpia-accent)]/60 ${
          isHorizontal ? "w-1 cursor-col-resize" : "h-1 cursor-row-resize"
        }`}
      />
      <div style={{ flex: 1 - node.ratio }} className="flex min-h-0 min-w-0">
        <SplitTreeNode
          workspaceId={workspaceId}
          node={node.second}
          focusedGroupId={focusedGroupId}
          renderTabContent={renderTabContent}
        />
      </div>
    </div>
  );
}

export function TabGroupSplitLayout({ workspaceId, renderTabContent }: TabGroupSplitLayoutProps) {
  const ensureWorkspaceTabs = useTabsStore((s) => s.ensureWorkspaceTabs);
  const wsTabs = useTabsStore((s) => s.byWorkspace[workspaceId]);

  React.useEffect(() => {
    ensureWorkspaceTabs(workspaceId);
  }, [ensureWorkspaceTabs, workspaceId]);

  if (!wsTabs) return null;

  return (
    <div className="flex min-h-0 flex-1 p-1.5">
      <SplitTreeNode
        workspaceId={workspaceId}
        node={wsTabs.root}
        focusedGroupId={wsTabs.focusedGroupId}
        renderTabContent={renderTabContent}
      />
    </div>
  );
}
