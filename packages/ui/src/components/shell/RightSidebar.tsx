import React, { useCallback, useEffect, useState } from "react";
import {
  BookOpen,
  CheckCircle2,
  Files,
  GitBranch,
  MessageSquare,
  PanelRightClose,
  Plug,
  RefreshCw,
} from "lucide-react";
import type {
  ChatSessionRecord,
  FileTreeEntry,
  GitChangedFile,
  HarpiaTransport,
  ListeningPortInfo,
  MemorySearchHit,
  WorkspaceRecord,
} from "@harpia/protocol";
import type { RightSidebarTab } from "../../store/slices/layoutSlice";
import { useTranslation } from "../../i18n";

export interface RightSidebarProps {
  transport: HarpiaTransport;
  workspace: WorkspaceRecord | null;
  width: number;
  activeTab: RightSidebarTab;
  activityPosition: "top" | "side";
  onChangeTab: (tab: RightSidebarTab) => void;
  onChangeActivityPosition: (pos: "top" | "side") => void;
  onResizeWidth: (width: number) => void;
  onClose: () => void;
  onOpenFileInEditor?: (relativePath: string) => void;
}

const TAB_SPECS: { id: RightSidebarTab; labelKey: string; icon: React.ReactNode }[] = [
  { id: "files", labelKey: "rightSidebar.files", icon: <Files className="h-3.5 w-3.5" /> },
  {
    id: "source-control",
    labelKey: "rightSidebar.sourceControl",
    icon: <GitBranch className="h-3.5 w-3.5" />,
  },
  { id: "checks", labelKey: "rightSidebar.checks", icon: <CheckCircle2 className="h-3.5 w-3.5" /> },
  { id: "ports", labelKey: "rightSidebar.ports", icon: <Plug className="h-3.5 w-3.5" /> },
  { id: "memory", labelKey: "rightSidebar.memory", icon: <BookOpen className="h-3.5 w-3.5" /> },
  {
    id: "sessions",
    labelKey: "rightSidebar.sessions",
    icon: <MessageSquare className="h-3.5 w-3.5" />,
  },
];

export function RightSidebar({
  transport,
  workspace,
  width,
  activeTab,
  activityPosition,
  onChangeTab,
  onChangeActivityPosition,
  onResizeWidth,
  onClose,
  onOpenFileInEditor,
}: RightSidebarProps) {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(false);
  const [files, setFiles] = useState<FileTreeEntry[]>([]);
  const [changedFiles, setChangedFiles] = useState<GitChangedFile[]>([]);
  const [ports, setPorts] = useState<ListeningPortInfo[]>([]);
  const [sessions, setSessions] = useState<ChatSessionRecord[]>([]);
  const [memoryQuery, setMemoryQuery] = useState("");
  const [memoryHits, setMemoryHits] = useState<MemorySearchHit[]>([]);

  const loadActiveTab = useCallback(async () => {
    setLoading(true);
    try {
      if (activeTab === "files" && workspace) {
        const list = await transport.call<FileTreeEntry[]>("file.listDir", {
          workspaceId: workspace.id,
          relativePath: "",
        });
        setFiles(list);
      } else if (activeTab === "source-control" && workspace) {
        const list = await transport.call<GitChangedFile[]>("git.changedFiles", {
          id: workspace.id,
        });
        setChangedFiles(list);
      } else if (activeTab === "ports") {
        const list = await transport.call<ListeningPortInfo[]>("terminal.ports", null);
        setPorts(list);
      } else if (activeTab === "sessions" && workspace) {
        const list = await transport.call<ChatSessionRecord[]>("chat.list", {
          workspaceId: workspace.id,
        });
        setSessions(list);
      } else if (activeTab === "memory") {
        const hits = await transport.call<MemorySearchHit[]>("memory.search", {
          query: memoryQuery.trim() || "a",
          projectId: workspace?.projectId ?? null,
        });
        setMemoryHits(hits);
      }
    } catch {
      // Keep previous list on transient RPC errors
    } finally {
      setLoading(false);
    }
  }, [activeTab, memoryQuery, transport, workspace]);

  useEffect(() => {
    void loadActiveTab();
  }, [loadActiveTab]);

  const startResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = width;
    const target = e.currentTarget;
    target.setPointerCapture(e.pointerId);

    const onMove = (moveEv: PointerEvent) => {
      const next = Math.max(240, Math.min(540, startWidth + (startX - moveEv.clientX)));
      onResizeWidth(next);
    };
    const onUp = () => {
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onUp);
    };
    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onUp);
  };

  const activityBar = (
    <div
      className={`flex shrink-0 items-center gap-1 border-[var(--border)] bg-[var(--tab-bar)] ${
        activityPosition === "top"
          ? "justify-between border-b px-2 py-1.5"
          : "w-10 flex-col border-l py-2"
      }`}
    >
      <div className={`flex items-center gap-1 ${activityPosition === "side" ? "flex-col" : ""}`}>
        {TAB_SPECS.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              title={t(tab.labelKey)}
              aria-label={t(tab.labelKey)}
              onClick={() => onChangeTab(tab.id)}
              className={`flex h-7 w-7 items-center justify-center rounded-md ${
                active
                  ? "bg-[var(--tab-active)] text-[var(--color-harpia-accent)]"
                  : "text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
              }`}
            >
              {tab.icon}
            </button>
          );
        })}
      </div>

      <div className={`flex items-center gap-1 ${activityPosition === "side" ? "mt-auto flex-col" : ""}`}>
        <button
          type="button"
          title="Refresh panel"
          onClick={() => void loadActiveTab()}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
        </button>
        <button
          type="button"
          title={`Move bar to ${activityPosition === "top" ? "side" : "top"}`}
          onClick={() => onChangeActivityPosition(activityPosition === "top" ? "side" : "top")}
          className="rounded px-1 py-0.5 text-[10px] text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
        >
          {activityPosition === "top" ? "Side" : "Top"}
        </button>
        <button
          type="button"
          title="Close right sidebar"
          onClick={onClose}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--muted-foreground)] hover:bg-[var(--muted)] hover:text-[var(--foreground)]"
        >
          <PanelRightClose className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );

  return (
    <aside
      style={{ width }}
      className="relative flex shrink-0 border-l border-[var(--border)] bg-[var(--worktree-sidebar)]"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize right sidebar"
        onPointerDown={startResize}
        className="absolute top-0 bottom-0 left-0 z-10 w-1 cursor-col-resize hover:bg-[var(--color-harpia-accent)]/60"
      />
      <div
        className={`flex min-w-0 flex-1 ${
          activityPosition === "top" ? "flex-col" : "flex-row"
        }`}
      >
        {activityPosition === "top" && activityBar}
        <div className="min-h-0 flex-1 overflow-y-auto p-2.5 text-xs">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-[var(--muted-foreground)]">
              {t(TAB_SPECS.find((x) => x.id === activeTab)?.labelKey ?? "rightSidebar.files")}
            </span>
            {workspace && (
              <span className="truncate font-mono text-[10px] text-[var(--muted-foreground)]">
                {workspace.displayName || workspace.name}
              </span>
            )}
          </div>

          {activeTab === "files" && (
            <div className="flex flex-col gap-0.5">
              {!workspace ? (
                <p className="text-[var(--muted-foreground)]">Select a workspace to browse files.</p>
              ) : files.length === 0 ? (
                <p className="text-[var(--muted-foreground)]">Directory is empty.</p>
              ) : (
                files.map((entry) => (
                  <button
                    key={entry.relativePath}
                    type="button"
                    onClick={() => {
                      if (!entry.isDir) onOpenFileInEditor?.(entry.relativePath);
                    }}
                    className="flex items-center justify-between gap-2 rounded px-2 py-1 text-left hover:bg-[var(--muted)]"
                  >
                    <span className="truncate font-mono text-[11px]">
                      {entry.isDir ? `${entry.name}/` : entry.name}
                    </span>
                    {!entry.isDir && (
                      <span className="harpia-tabular shrink-0 text-[10px] text-[var(--muted-foreground)]">
                        {entry.sizeBytes}B
                      </span>
                    )}
                  </button>
                ))
              )}
            </div>
          )}

          {activeTab === "source-control" && (
            <div className="flex flex-col gap-1">
              {changedFiles.length === 0 ? (
                <p className="text-[var(--muted-foreground)]">Working tree clean.</p>
              ) : (
                changedFiles.map((f) => (
                  <button
                    key={f.relativePath}
                    type="button"
                    onClick={() => onOpenFileInEditor?.(f.relativePath)}
                    className="flex items-center justify-between gap-2 rounded px-2 py-1 text-left hover:bg-[var(--muted)]"
                  >
                    <span className="truncate font-mono text-[11px]">{f.relativePath}</span>
                    <span className="shrink-0 rounded bg-[var(--muted)] px-1 font-mono text-[10px] text-[var(--color-harpia-accent)]">
                      {f.status}
                    </span>
                  </button>
                ))
              )}
            </div>
          )}

          {activeTab === "checks" && (
            <div className="rounded-lg border border-[var(--border)] bg-[var(--card)] p-2.5 text-[11px] text-[var(--muted-foreground)]">
              Branch CI checks and hosted PR reviews appear here when a remote forge is linked.
            </div>
          )}

          {activeTab === "ports" && (
            <div className="flex flex-col gap-1">
              {ports.length === 0 ? (
                <p className="text-[var(--muted-foreground)]">No listening dev ports detected.</p>
              ) : (
                ports.map((p) => (
                  <div
                    key={`${p.address}-${p.port}-${p.pid ?? "na"}`}
                    className="flex items-center justify-between rounded border border-[var(--border)] bg-[var(--card)] px-2 py-1.5"
                  >
                    <span className="harpia-tabular font-mono font-medium">:{p.port}</span>
                    <span className="truncate text-[10px] text-[var(--muted-foreground)]">
                      {p.processName || p.address}
                    </span>
                  </div>
                ))
              )}
            </div>
          )}

          {activeTab === "memory" && (
            <div className="flex flex-col gap-2">
              <input
                type="search"
                value={memoryQuery}
                onChange={(e) => setMemoryQuery(e.target.value)}
                placeholder="Search AI memory wiki..."
                className="w-full rounded-md border border-[var(--border)] bg-[var(--input-surface)] px-2 py-1 text-xs"
              />
              {memoryHits.length === 0 ? (
                <p className="text-[var(--muted-foreground)]">No memory pages matched.</p>
              ) : (
                memoryHits.map((h) => (
                  <div
                    key={h.slug}
                    className="rounded border border-[var(--border)] bg-[var(--card)] p-2"
                  >
                    <div className="font-medium text-[var(--foreground)]">{h.title}</div>
                    <div className="mt-0.5 line-clamp-2 text-[11px] text-[var(--muted-foreground)]">
                      {h.snippet}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {activeTab === "sessions" && (
            <div className="flex flex-col gap-1">
              {sessions.length === 0 ? (
                <p className="text-[var(--muted-foreground)]">No chat sessions yet.</p>
              ) : (
                sessions.map((s) => (
                  <div
                    key={s.id}
                    className="rounded border border-[var(--border)] bg-[var(--card)] px-2 py-1.5"
                  >
                    <div className="truncate font-medium">{s.title}</div>
                    <div className="mt-0.5 flex items-center justify-between text-[10px] text-[var(--muted-foreground)]">
                      <span>{s.agentId}</span>
                      <span>{s.status}</span>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
        {activityPosition === "side" && activityBar}
      </div>
    </aside>
  );
}
