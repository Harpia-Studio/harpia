import { useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Archive,
  Binary,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Code2,
  Cpu,
  Folder,
  FolderGit2,
  FolderKanban,
  GitBranch,
  HardDrive,
  LayoutGrid,
  MessageSquare,
  Moon,
  PanelLeft,
  PanelRight,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Scale,
  Search,
  Settings,
  Sun,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import type { AppChannel, HarpiaTransport, ProjectRecord, WorkspaceRecord } from "@harpia/protocol";
import { HarpiaMark } from "@harpia/brand/react";
import { useHarpiaStore } from "./store/useHarpiaStore";
import { TerminalWorkbench } from "./terminal/TerminalWorkbench";
import { CodeAndDiffWorkbench } from "./editor/CodeAndDiffWorkbench";
import { AgentChatWorkbench } from "./chat/AgentChatWorkbench";
import { CommandPalette } from "./components/CommandPalette";
import { AgentDashboard } from "./components/AgentDashboard";
import { StatusBar } from "./components/StatusBar";
import { SettingsModal } from "./components/SettingsModal";
import { ApprovalModal } from "./components/ApprovalModal";
import { useAgentControlBridge } from "./hooks/useAgentControlBridge";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ConfirmationDialogProvider, Toaster } from "./components/ui";
import {
  AppRail,
  QuickOpenModal,
  RightSidebar,
  SetupGuideModal,
  TabGroupSplitLayout,
  WorkspaceCleanupDialog,
  WorkspaceSpacePanel,
  ZoomOverlay,
  type RailDestinationId,
} from "./components/shell";
import { BrowserPane, EmulatorPane } from "./components/panes/BrowserAndEmulatorPanes";
import {
  AiMemoryRailPage,
  AutomationsRailPage,
  MobilePairingRailPage,
  PluginsRailPage,
  SkillsRailPage,
  TasksRailPage,
} from "./components/pages/RailPages";
import { useAppearanceStore } from "./store/slices/appearanceSlice";
import { useLayoutStore } from "./store/slices/layoutSlice";
import { useTabsStore } from "./store/slices/tabsSlice";
import { watchSystemTheme, applyDocumentTheme } from "./appearance/themeEngine";
import { translate } from "./i18n";

export interface HarpiaAppProps {
  transport: HarpiaTransport;
  thirdPartyLicensesText?: string;
}

function channelBadgeStyle(channel: AppChannel | null): string {
  switch (channel) {
    case "prod":
      return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
    case "preview":
      return "bg-amber-500/15 text-amber-300 border-amber-500/30";
    case "dev":
      return "bg-[#D9531E]/20 text-[#ff8a5b] border-[#D9531E]/40";
    case null:
      return "bg-slate-500/15 text-slate-300 border-slate-500/30";
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function HarpiaApp({ transport, thirdPartyLicensesText }: HarpiaAppProps) {
  const {
    systemInfo,
    projects,
    workspaces,
    deletedWorkspaces,
    selectedWorkspaceId,
    workspaceHistory,
    historyIndex,
    gitStatusById,
    gitStatusErrorById,
    spaceReport,
    activeView,
    activeWorkbenchTab,
    appRailVisible,
    sidebarOpen,
    sidebarWidth,
    locale,
    commandPaletteOpen,
    commandPaletteMode,
    settingsOpen,
    settingsTab,
    statusBarVisibility,
    lastPing,
    lastBinaryEcho,
    error,
    isLoading,
    isMutating,
    licensesOpen,
    clearError,
    setActiveView,
    setActiveWorkbenchTab,
    setSelectedWorkspaceId,
    navigateWorkspaceBack,
    navigateWorkspaceForward,
    setAppRailVisible,
    setSidebarOpen,
    setSidebarWidth,
    setLocale,
    openCommandPalette,
    closeCommandPalette,
    openSettings,
    closeSettings,
    setSettingsTab,
    toggleStatusBarWidget,
    setLicensesOpen,
    resetForTransport,
    refreshAll,
    refreshGitStatus,
    refreshSpaceReport,
    addProject,
    removeProject,
    createWorkspace,
    togglePin,
    toggleSleep,
    archiveWorkspace,
    restoreWorkspace,
    deleteWorkspacePermanent,
    runPing,
    runBinaryEcho,
  } = useHarpiaStore();

  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [projectPathInput, setProjectPathInput] = useState("");
  const [projectNameInput, setProjectNameInput] = useState("");

  const [newWsProject, setNewWsProject] = useState<ProjectRecord | null>(null);
  const [wsNameInput, setWsNameInput] = useState("");
  const [wsBranchInput, setWsBranchInput] = useState("");
  const [wsBaseInput, setWsBaseInput] = useState("");
  const [wsSparseInput, setWsSparseInput] = useState("");

  const [trashOpen, setTrashOpen] = useState(false);
  const [confirmForceDeleteId, setConfirmForceDeleteId] = useState<string | null>(null);
  const [confirmRemoveProjectId, setConfirmRemoveProjectId] = useState<string | null>(null);
  const [isDraggingSidebar, setIsDraggingSidebar] = useState(false);
  const draggingSidebarRef = useRef(false);
  const [quickOpenVisible, setQuickOpenVisible] = useState(false);
  const [setupGuideOpen, setSetupGuideOpen] = useState(false);
  const [cleanupDialogOpen, setCleanupDialogOpen] = useState(false);
  const [splitTabsEnabled, setSplitTabsEnabled] = useState(true);
  const [railPage, setRailPage] = useState<RailDestinationId | null>(null);

  const appearancePrefs = useAppearanceStore((s) => s.preferences);
  const hydrateAppearance = useAppearanceStore((s) => s.hydrateFromTransport);
  const stepZoom = useAppearanceStore((s) => s.stepZoom);
  const setZoomPercent = useAppearanceStore((s) => s.setZoomPercent);

  const rightSidebarOpen = useLayoutStore((s) => s.rightSidebarOpen);
  const rightSidebarWidth = useLayoutStore((s) => s.rightSidebarWidth);
  const rightSidebarTab = useLayoutStore((s) => s.rightSidebarTab);
  const rightSidebarActivityPosition = useLayoutStore((s) => s.rightSidebarActivityPosition);
  const appRailAutoHide = useLayoutStore((s) => s.appRailAutoHide);
  const hydrateLayout = useLayoutStore((s) => s.hydrateLayout);
  const patchLayout = useLayoutStore((s) => s.patchLayout);
  const toggleRightSidebar = useLayoutStore((s) => s.toggleRightSidebar);
  const setRightSidebarTab = useLayoutStore((s) => s.setRightSidebarTab);
  const cycleRecentTab = useTabsStore((s) => s.cycleRecentTab);
  const agentControl = useAgentControlBridge(transport);

  useEffect(() => {
    resetForTransport();
    void refreshAll(transport);
    void hydrateAppearance(transport);
    void hydrateLayout(transport);
  }, [resetForTransport, refreshAll, hydrateAppearance, hydrateLayout, transport]);

  useEffect(() => {
    return watchSystemTheme(() => {
      applyDocumentTheme(useAppearanceStore.getState().preferences);
    });
  }, []);

  useEffect(() => {
    if (!selectedWorkspaceId) return;
    void refreshGitStatus(transport, selectedWorkspaceId);
  }, [selectedWorkspaceId, refreshGitStatus, transport]);

  // Global keyboard shortcuts (Cmd/Ctrl+K, Cmd/Ctrl+P, Cmd/Ctrl+,, Cmd/Ctrl+B, Alt+Left/Right, Escape)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;

      if (event.key === "Escape") {
        if (commandPaletteOpen) {
          event.preventDefault();
          closeCommandPalette();
          return;
        }
        if (licensesOpen) {
          event.preventDefault();
          setLicensesOpen(false);
          return;
        }
        if (addProjectOpen) {
          event.preventDefault();
          setAddProjectOpen(false);
          return;
        }
        if (newWsProject !== null) {
          event.preventDefault();
          setNewWsProject(null);
          return;
        }
        if (settingsOpen) {
          event.preventDefault();
          closeSettings();
          return;
        }
        return;
      }

      // Do not hijack terminal shortcuts when focus is inside xterm.js
      const targetEl = event.target as HTMLElement | null;
      if (targetEl && targetEl.closest(".xterm")) {
        return;
      }

      const isEditable =
        targetEl !== null &&
        (targetEl.tagName === "INPUT" ||
          targetEl.tagName === "TEXTAREA" ||
          targetEl.tagName === "SELECT" ||
          targetEl.isContentEditable);

      const mod = event.metaKey || event.ctrlKey;
      const key = event.key.toLowerCase();

      if (mod && key === "k") {
        event.preventDefault();
        openCommandPalette("all");
        return;
      }
      if (mod && key === "p") {
        event.preventDefault();
        setQuickOpenVisible(true);
        return;
      }
      if (mod && event.altKey && key === "b" && !isEditable) {
        event.preventDefault();
        toggleRightSidebar(transport);
        return;
      }
      if (mod && (event.key === "=" || event.key === "+")) {
        event.preventDefault();
        stepZoom(10, transport);
        return;
      }
      if (mod && event.key === "-") {
        event.preventDefault();
        stepZoom(-10, transport);
        return;
      }
      if (mod && event.key === "0") {
        event.preventDefault();
        setZoomPercent(100, transport);
        return;
      }
      if (event.ctrlKey && !event.metaKey && event.key === "Tab" && selectedWorkspaceId) {
        event.preventDefault();
        cycleRecentTab(selectedWorkspaceId, event.shiftKey);
        return;
      }
      if (mod && event.key === ",") {
        event.preventDefault();
        openSettings();
        return;
      }
      if (mod && key === "b" && !isEditable) {
        event.preventDefault();
        setSidebarOpen(!sidebarOpen);
        return;
      }
      if (event.altKey && !isEditable && event.key === "ArrowLeft") {
        event.preventDefault();
        navigateWorkspaceBack();
        return;
      }
      if (event.altKey && !isEditable && event.key === "ArrowRight") {
        event.preventDefault();
        navigateWorkspaceForward();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    commandPaletteOpen,
    settingsOpen,
    licensesOpen,
    addProjectOpen,
    newWsProject,
    sidebarOpen,
    openCommandPalette,
    closeCommandPalette,
    openSettings,
    closeSettings,
    setSidebarOpen,
    navigateWorkspaceBack,
    navigateWorkspaceForward,
    setLicensesOpen,
  ]);

  // Cleanup sidebar drag on window blur
  useEffect(() => {
    const stopDrag = () => {
      draggingSidebarRef.current = false;
      setIsDraggingSidebar(false);
    };
    window.addEventListener("blur", stopDrag);
    return () => window.removeEventListener("blur", stopDrag);
  }, []);

  const channel: AppChannel | null = systemInfo?.channel ?? null;
  const selectedWorkspace: WorkspaceRecord | null =
    workspaces.find((w) => w.id === selectedWorkspaceId) ?? null;
  const selectedProject: ProjectRecord | null = selectedWorkspace
    ? (projects.find((p) => p.id === selectedWorkspace.projectId) ?? null)
    : null;
  const selectedGitStatus = selectedWorkspace ? gitStatusById[selectedWorkspace.id] : undefined;
  const selectedGitError = selectedWorkspace ? gitStatusErrorById[selectedWorkspace.id] : undefined;
  const isRootWorkspace = Boolean(
    selectedWorkspace && selectedProject && selectedWorkspace.path === selectedProject.rootPath
  );

  const canGoBack = historyIndex > 0;
  const canGoForward = historyIndex >= 0 && historyIndex < workspaceHistory.length - 1;

  const handleAddProjectSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projectPathInput.trim()) return;
    const ok = await addProject(transport, {
      rootPath: projectPathInput.trim(),
      name: projectNameInput.trim() || null,
      icon: null,
      groupName: null,
    });
    if (ok) {
      setProjectPathInput("");
      setProjectNameInput("");
      setAddProjectOpen(false);
    }
  };

  const handleCreateWorkspaceSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newWsProject || !wsNameInput.trim()) return;
    const sparsePaths = wsSparseInput
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const ok = await createWorkspace(transport, {
      projectId: newWsProject.id,
      name: wsNameInput.trim(),
      branch: wsBranchInput.trim() || null,
      baseRef: wsBaseInput.trim() || null,
      parentWorkspaceId: null,
      emoji: null,
      sparsePaths: sparsePaths.length > 0 ? sparsePaths : null,
      allowHooks: false,
    });
    if (ok) {
      setWsNameInput("");
      setWsBranchInput("");
      setWsBaseInput("");
      setWsSparseInput("");
      setNewWsProject(null);
    }
  };

  return (
    <div
      className={`flex h-full flex-col bg-harpia-bg text-harpia-text ${
        isDraggingSidebar ? "cursor-col-resize select-none" : ""
      }`}
    >
      <div className="flex min-h-0 flex-1">
        {/* Optional Left App Rail */}
        {appRailVisible ? (
          <AppRail
            activeView={railPage ?? (activeView as RailDestinationId)}
            onSelectView={(dest) => {
              if (dest === "workspace" || dest === "dashboard" || dest === "diagnostics") {
                setRailPage(null);
                setActiveView(dest);
              } else if (dest === "settings") {
                openSettings("agents");
              } else {
                setRailPage(dest);
              }
            }}
            onOpenSettings={() => openSettings("agents")}
            onOpenLicenses={() => setLicensesOpen(true)}
            onOpenSetupGuide={() => setSetupGuideOpen(true)}
            autoHide={appRailAutoHide}
            onToggleAutoHide={() =>
              patchLayout({ appRailAutoHide: !appRailAutoHide }, transport)
            }
          />
        ) : null}

        {/* Collapsible & Resizable Left Sidebar: Projects, Workspaces & Trash */}
        {sidebarOpen ? (
          <>
            <aside
              style={{ width: `${sidebarWidth}px` }}
              className="flex shrink-0 flex-col border-r border-harpia-border bg-[#12151b]"
            >
              <div className="flex items-center justify-between border-b border-harpia-border px-3.5 py-2.5">
                <div className="flex min-w-0 items-center gap-2">
                  <HarpiaMark theme="transparent" size={22} className="shrink-0" />
                  <span className="truncate text-xs font-semibold tracking-wide text-harpia-text">
                    {systemInfo?.appName ?? "Harpia"}
                  </span>
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${channelBadgeStyle(channel)}`}
                  >
                    {channel ?? "..."}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    clearError();
                    setAddProjectOpen(true);
                  }}
                  title="Add Project"
                  className="inline-flex items-center gap-1 rounded-md bg-harpia-accent px-2 py-1 text-[11px] font-semibold text-white hover:bg-harpia-accent-hover"
                >
                  <Plus className="h-3 w-3" />
                  {translate(locale, "sidebar.addProject")}
                </button>
              </div>

              {/* Projects & Worktrees List */}
              <div className="flex-1 overflow-y-auto p-2.5">
                {isLoading && projects.length === 0 ? (
                  <div className="py-8 text-center text-xs text-harpia-muted">
                    Loading projects...
                  </div>
                ) : projects.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-harpia-border p-4 text-center">
                    <p className="text-xs font-medium text-harpia-text">No projects yet</p>
                    <p className="mt-1 text-[11px] text-harpia-muted">
                      Add a local Git repository or folder to create isolated worktrees.
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        clearError();
                        setAddProjectOpen(true);
                      }}
                      className="mt-3 inline-flex items-center gap-1.5 rounded-md border border-harpia-border bg-harpia-elevated px-2.5 py-1 text-xs font-medium text-harpia-text hover:border-harpia-accent/60"
                    >
                      <Plus className="h-3.5 w-3.5 text-harpia-accent" />
                      Add Project
                    </button>
                  </div>
                ) : (
                  <div className="space-y-4">
                    {projects.map((proj) => {
                      const projWorkspaces = workspaces.filter((w) => w.projectId === proj.id);
                      return (
                        <div key={proj.id}>
                          <div className="mb-1 flex items-center justify-between px-1">
                            <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-harpia-muted">
                              {proj.kind === "git" ? (
                                <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-harpia-accent" />
                              ) : (
                                <Folder className="h-3.5 w-3.5 shrink-0 text-sky-400" />
                              )}
                              <span className="truncate" title={proj.rootPath}>
                                {proj.name}
                              </span>
                            </div>
                            <div className="flex items-center gap-0.5">
                              <button
                                type="button"
                                aria-label={`New workspace in ${proj.name}`}
                                onClick={() => {
                                  clearError();
                                  setNewWsProject(proj);
                                }}
                                title="New Worktree / Workspace"
                                className="rounded p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
                              >
                                <Plus className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                disabled={isMutating}
                                aria-label={
                                  confirmRemoveProjectId === proj.id
                                    ? `Confirm remove project ${proj.name}`
                                    : `Remove project ${proj.name}`
                                }
                                onClick={() => {
                                  if (confirmRemoveProjectId === proj.id) {
                                    setConfirmRemoveProjectId(null);
                                    void removeProject(transport, proj.id);
                                  } else {
                                    setConfirmRemoveProjectId(proj.id);
                                  }
                                }}
                                onBlur={() => {
                                  if (confirmRemoveProjectId === proj.id) {
                                    setConfirmRemoveProjectId(null);
                                  }
                                }}
                                title={
                                  confirmRemoveProjectId === proj.id
                                    ? "Click again to confirm removing project"
                                    : "Remove Project"
                                }
                                className={`rounded p-1 disabled:opacity-50 ${
                                  confirmRemoveProjectId === proj.id
                                    ? "bg-red-500/20 text-red-300"
                                    : "text-harpia-muted hover:bg-red-500/15 hover:text-red-300"
                                }`}
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            </div>
                          </div>

                          <div className="space-y-0.5">
                            {projWorkspaces.map((ws) => {
                              const isSelected =
                                activeView === "workspace" && ws.id === selectedWorkspaceId;
                              return (
                                <div
                                  key={ws.id}
                                  className={`group flex items-center justify-between gap-1 rounded-md px-2 py-1.5 text-xs ${
                                    isSelected
                                      ? "bg-harpia-accent/15 text-harpia-text ring-1 ring-harpia-accent/35"
                                      : "text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
                                  }`}
                                >
                                  <button
                                    type="button"
                                    onClick={() => setSelectedWorkspaceId(ws.id)}
                                    className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                                  >
                                    <GitBranch
                                      className={`h-3 w-3 shrink-0 ${
                                        isSelected ? "text-harpia-accent" : "text-harpia-muted"
                                      }`}
                                    />
                                    <span className="truncate font-medium">{ws.name}</span>
                                    {ws.isSleeping ? (
                                      <Moon
                                        className="h-3 w-3 shrink-0 text-sky-400"
                                        aria-label="Sleeping"
                                      />
                                    ) : null}
                                    {ws.isPinned ? (
                                      <Pin
                                        className="h-2.5 w-2.5 shrink-0 text-amber-400"
                                        aria-label="Pinned"
                                      />
                                    ) : null}
                                  </button>
                                  <div className="flex shrink-0 items-center gap-0.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
                                    <button
                                      type="button"
                                      aria-label={ws.isPinned ? "Unpin workspace" : "Pin workspace"}
                                      onClick={() => void togglePin(transport, ws)}
                                      className="rounded p-0.5 text-harpia-muted hover:text-harpia-text"
                                    >
                                      <Pin className="h-3 w-3" />
                                    </button>
                                    <button
                                      type="button"
                                      aria-label={
                                        ws.isSleeping ? "Wake workspace" : "Sleep workspace"
                                      }
                                      onClick={() => void toggleSleep(transport, ws)}
                                      className="rounded p-0.5 text-harpia-muted hover:text-harpia-text"
                                    >
                                      {ws.isSleeping ? (
                                        <Sun className="h-3 w-3" />
                                      ) : (
                                        <Moon className="h-3 w-3" />
                                      )}
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Recently Deleted Trash Toggle */}
              <div className="border-t border-harpia-border p-2.5">
                <button
                  type="button"
                  onClick={() => {
                    setTrashOpen((prev) => {
                      if (prev) setConfirmForceDeleteId(null);
                      return !prev;
                    });
                  }}
                  className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-xs text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Archive className="h-3.5 w-3.5" />
                    {translate(locale, "sidebar.recentlyDeleted")}
                  </span>
                  <span className="harpia-tabular rounded bg-harpia-bg px-1.5 py-0.5 text-[10px]">
                    {deletedWorkspaces.length}
                  </span>
                </button>
                {trashOpen && deletedWorkspaces.length > 0 ? (
                  <div className="mt-2 max-h-40 space-y-1 overflow-y-auto">
                    {deletedWorkspaces.map((ws) => (
                      <div
                        key={ws.id}
                        className="flex items-center justify-between gap-1 rounded border border-harpia-border bg-harpia-bg px-2 py-1 text-[11px]"
                      >
                        <span className="truncate text-harpia-muted">{ws.name}</span>
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            aria-label={`Restore ${ws.name}`}
                            onClick={() => void restoreWorkspace(transport, ws.id)}
                            className="rounded p-0.5 text-emerald-400 hover:bg-emerald-500/15"
                          >
                            <RotateCcw className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            aria-label={`Delete ${ws.name} permanently`}
                            onClick={() => {
                              if (confirmForceDeleteId === ws.id) {
                                void deleteWorkspacePermanent(transport, ws.id, true);
                                setConfirmForceDeleteId(null);
                              } else {
                                setConfirmForceDeleteId(ws.id);
                              }
                            }}
                            onBlur={() => {
                              if (confirmForceDeleteId === ws.id) {
                                setConfirmForceDeleteId(null);
                              }
                            }}
                            className="rounded p-0.5 text-red-400 hover:bg-red-500/15"
                            title={
                              confirmForceDeleteId === ws.id
                                ? "Click again to permanently delete"
                                : "Delete permanently"
                            }
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            </aside>

            {/* Sidebar Resize Handle */}
            <div
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label="Resize projects sidebar"
              aria-valuemin={210}
              aria-valuemax={420}
              aria-valuenow={sidebarWidth}
              onPointerDown={(e) => {
                draggingSidebarRef.current = true;
                setIsDraggingSidebar(true);
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                if (!draggingSidebarRef.current) return;
                const railOffset = appRailVisible ? 52 : 0;
                setSidebarWidth(e.clientX - railOffset);
              }}
              onPointerUp={(e) => {
                draggingSidebarRef.current = false;
                setIsDraggingSidebar(false);
                if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                }
              }}
              onPointerCancel={() => {
                draggingSidebarRef.current = false;
                setIsDraggingSidebar(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowLeft") {
                  e.preventDefault();
                  setSidebarWidth(sidebarWidth - 16);
                } else if (e.key === "ArrowRight") {
                  e.preventDefault();
                  setSidebarWidth(sidebarWidth + 16);
                }
              }}
              className="w-1.5 shrink-0 cursor-col-resize bg-transparent hover:bg-harpia-accent/40 focus-visible:bg-harpia-accent/60"
            />
          </>
        ) : null}

        {/* Main Shell Area: Top Titlebar + Active View */}
        <div className="flex min-w-0 flex-1 flex-col">
          {/* Custom Titlebar */}
          <header className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-harpia-border bg-harpia-surface px-3.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                aria-label={sidebarOpen ? "Collapse sidebar" : "Expand sidebar"}
                onClick={() => setSidebarOpen(!sidebarOpen)}
                title="Toggle Sidebar (Ctrl+B)"
                className="rounded-md p-1.5 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
              >
                <PanelLeft className="h-4 w-4" />
              </button>

              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  aria-label="Previous workspace"
                  disabled={!canGoBack}
                  onClick={navigateWorkspaceBack}
                  title="Back (Alt+Left)"
                  className="rounded-md p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text disabled:opacity-35"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  aria-label="Next workspace"
                  disabled={!canGoForward}
                  onClick={navigateWorkspaceForward}
                  title="Forward (Alt+Right)"
                  className="rounded-md p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text disabled:opacity-35"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>

              <div className="mx-1 h-4 w-px bg-harpia-border" />

              {activeView === "workspace" && selectedWorkspace ? (
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-xs font-semibold text-harpia-text">
                    {selectedWorkspace.name}
                  </span>
                  {selectedGitStatus?.branch ? (
                    <span className="hidden rounded border border-harpia-border bg-harpia-bg px-1.5 py-0.5 font-mono text-[10px] text-harpia-muted sm:inline">
                      {selectedGitStatus.branch}
                    </span>
                  ) : null}
                </div>
              ) : (
                <span className="text-xs font-semibold text-harpia-text">
                  {activeView === "dashboard" ? "Agent Dashboard" : "Core Diagnostics"}
                </span>
              )}
            </div>

            {/* Center Workbench Mode Tabs (when in Workspace view) */}
            {activeView === "workspace" && selectedWorkspace ? (
              <div
                role="tablist"
                aria-label="Workspace views"
                className="flex items-center gap-1 rounded-lg border border-harpia-border bg-harpia-bg p-0.5"
              >
                {(
                  [
                    { id: "chat", label: translate(locale, "tabs.chat"), icon: MessageSquare },
                    { id: "terminal", label: translate(locale, "tabs.terminal"), icon: Terminal },
                    { id: "editor", label: translate(locale, "tabs.editor"), icon: Code2 },
                    { id: "overview", label: translate(locale, "tabs.overview"), icon: HardDrive },
                  ] as const
                ).map((tab) => {
                  const Icon = tab.icon;
                  const active = activeWorkbenchTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      role="tab"
                      aria-label={tab.label}
                      title={tab.label}
                      aria-selected={active}
                      onClick={() => setActiveWorkbenchTab(tab.id)}
                      className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium ${
                        active
                          ? "bg-harpia-elevated text-harpia-text shadow-sm"
                          : "text-harpia-muted hover:text-harpia-text"
                      }`}
                    >
                      <Icon
                        className={`h-3.5 w-3.5 ${active ? "text-harpia-accent" : "text-harpia-muted"}`}
                      />
                      <span className="hidden md:inline">{tab.label}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {/* Right Titlebar Actions */}
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => openCommandPalette("all")}
                className="inline-flex items-center gap-2 rounded-md border border-harpia-border bg-harpia-bg px-2.5 py-1 text-xs text-harpia-muted hover:border-harpia-accent/60 hover:text-harpia-text"
                title="Command Palette (Ctrl+K)"
              >
                <Search className="h-3.5 w-3.5" />
                <span className="hidden lg:inline">{translate(locale, "actions.search")}</span>
                <kbd className="rounded bg-harpia-elevated px-1 font-mono text-[10px]">Ctrl+K</kbd>
              </button>

              <button
                type="button"
                aria-label="Refresh workspace data"
                onClick={() => void refreshAll(transport)}
                disabled={isLoading}
                className="rounded-md border border-harpia-border bg-harpia-elevated p-1.5 text-harpia-muted hover:border-harpia-accent/60 hover:text-harpia-text disabled:opacity-50"
                title="Refresh"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${isLoading ? "animate-spin motion-reduce:animate-none" : ""}`}
                />
              </button>

              <button
                type="button"
                aria-label="Toggle Split Tab Groups"
                onClick={() => setSplitTabsEnabled((v) => !v)}
                className={`rounded-md border px-2 py-1 text-[11px] ${
                  splitTabsEnabled
                    ? "border-harpia-accent/50 bg-harpia-accent/15 text-harpia-accent"
                    : "border-harpia-border bg-harpia-elevated text-harpia-muted hover:text-harpia-text"
                }`}
                title="Toggle Split Tab Groups"
              >
                Splits
              </button>

              <button
                type="button"
                aria-label="Toggle Right Sidebar"
                onClick={() => toggleRightSidebar(transport)}
                className={`rounded-md border p-1.5 ${
                  rightSidebarOpen
                    ? "border-harpia-accent/50 bg-harpia-accent/15 text-harpia-accent"
                    : "border-harpia-border bg-harpia-elevated text-harpia-muted hover:border-harpia-accent/60 hover:text-harpia-text"
                }`}
                title="Toggle Right Sidebar (Ctrl+Alt+B)"
              >
                <PanelRight className="h-3.5 w-3.5" />
              </button>

              {!appRailVisible ? (
                <button
                  type="button"
                  aria-label="Open Settings"
                  onClick={() => openSettings("agents")}
                  className="rounded-md border border-harpia-border bg-harpia-elevated p-1.5 text-harpia-muted hover:border-harpia-accent/60 hover:text-harpia-text"
                  title="Settings (Ctrl+,)"
                >
                  <Settings className="h-3.5 w-3.5" />
                </button>
              ) : null}
            </div>
          </header>

          {/* Main Scrollable Content */}
          <main className="flex min-h-0 flex-1 flex-col overflow-y-auto p-4">
            {error ? (
              <div className="mb-4 flex items-center justify-between gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-2.5 text-xs text-red-200">
                <span>{error}</span>
                <button
                  type="button"
                  aria-label="Dismiss error"
                  onClick={clearError}
                  className="rounded p-0.5 text-red-200 hover:bg-red-500/20"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : null}

            {railPage === "tasks" ? (
              <TasksRailPage transport={transport} />
            ) : railPage === "automations" ? (
              <AutomationsRailPage transport={transport} />
            ) : railPage === "skills" ? (
              <SkillsRailPage transport={transport} />
            ) : railPage === "memory" ? (
              <AiMemoryRailPage transport={transport} />
            ) : railPage === "plugins" ? (
              <PluginsRailPage transport={transport} />
            ) : railPage === "mobile" || railPage === "artifacts" ? (
              <MobilePairingRailPage transport={transport} />
            ) : activeView === "dashboard" ? (
              <ErrorBoundary
                key={`dashboard:${selectedWorkspaceId ?? "none"}`}
                title="Agent Dashboard failed to render"
              >
                <AgentDashboard
                  transport={transport}
                  workspaces={workspaces}
                  onRevealWorkspace={(wsId) => {
                    setSelectedWorkspaceId(wsId);
                    setActiveWorkbenchTab("chat");
                  }}
                />
              </ErrorBoundary>
            ) : activeView === "workspace" ? (
              selectedWorkspace ? (
                splitTabsEnabled ? (
                  <TabGroupSplitLayout
                    workspaceId={selectedWorkspace.id}
                    renderTabContent={(tab) => {
                      if (tab.kind === "chat") {
                        return (
                          <ErrorBoundary
                            key={`chat:${selectedWorkspace.id}:${tab.id}`}
                            title="Agent Chat failed to render"
                          >
                            <div className="h-full overflow-y-auto p-3">
                              <AgentChatWorkbench
                                transport={transport}
                                workspaceId={selectedWorkspace.id}
                                isGitWorkspace={selectedWorkspace.kind === "worktree"}
                                isSleeping={selectedWorkspace.isSleeping}
                                onLaunchedTerminal={() => setActiveWorkbenchTab("terminal")}
                                onCheckpointRestored={() =>
                                  void refreshGitStatus(transport, selectedWorkspace.id)
                                }
                              />
                            </div>
                          </ErrorBoundary>
                        );
                      }
                      if (tab.kind === "terminal") {
                        return (
                          <ErrorBoundary
                            key={`term:${selectedWorkspace.id}:${tab.id}`}
                            title="Terminal failed to render"
                          >
                            <div className="h-full overflow-y-auto p-3">
                              <TerminalWorkbench
                                transport={transport}
                                workspaceId={selectedWorkspace.id}
                                workspacePath={selectedWorkspace.path}
                              />
                            </div>
                          </ErrorBoundary>
                        );
                      }
                      if (tab.kind === "editor" || tab.kind === "diff") {
                        return (
                          <ErrorBoundary
                            key={`editor:${selectedWorkspace.id}:${tab.id}`}
                            title="Code & Diff failed to render"
                          >
                            <div className="h-full overflow-y-auto p-3">
                              <CodeAndDiffWorkbench
                                transport={transport}
                                workspaceId={selectedWorkspace.id}
                                isGitWorkspace={selectedWorkspace.kind === "worktree"}
                              />
                            </div>
                          </ErrorBoundary>
                        );
                      }
                      if (tab.kind === "browser") {
                        return (
                          <ErrorBoundary
                            key={`browser:${selectedWorkspace.id}:${tab.id}`}
                            title="Browser Pane failed to render"
                          >
                            <BrowserPane transport={transport} workspaceId={selectedWorkspace.id} />
                          </ErrorBoundary>
                        );
                      }
                      if (tab.kind === "emulator") {
                        return (
                          <ErrorBoundary
                            key={`emulator:${selectedWorkspace.id}:${tab.id}`}
                            title="Emulator Pane failed to render"
                          >
                            <EmulatorPane transport={transport} workspaceId={selectedWorkspace.id} />
                          </ErrorBoundary>
                        );
                      }
                      return (
                        <div className="h-full overflow-y-auto p-4">
                          <WorkspaceSpacePanel
                            transport={transport}
                            onOpenCleanup={() => setCleanupDialogOpen(true)}
                          />
                        </div>
                      );
                    }}
                  />
                ) : activeWorkbenchTab === "chat" ? (
                  <ErrorBoundary
                    key={`chat:${selectedWorkspace.id}`}
                    title="Agent Chat failed to render"
                  >
                    <AgentChatWorkbench
                      transport={transport}
                      workspaceId={selectedWorkspace.id}
                      isGitWorkspace={selectedWorkspace.kind === "worktree"}
                      isSleeping={selectedWorkspace.isSleeping}
                      onLaunchedTerminal={() => setActiveWorkbenchTab("terminal")}
                      onCheckpointRestored={() =>
                        void refreshGitStatus(transport, selectedWorkspace.id)
                      }
                    />
                  </ErrorBoundary>
                ) : activeWorkbenchTab === "terminal" ? (
                  <ErrorBoundary
                    key={`terminal:${selectedWorkspace.id}`}
                    title="Terminal Workbench failed to render"
                  >
                    <TerminalWorkbench
                      key={selectedWorkspace.id}
                      transport={transport}
                      workspaceId={selectedWorkspace.id}
                      workspacePath={selectedWorkspace.path}
                    />
                  </ErrorBoundary>
                ) : activeWorkbenchTab === "editor" ? (
                  <ErrorBoundary
                    key={`editor:${selectedWorkspace.id}`}
                    title="Code & Diff failed to render"
                  >
                    <CodeAndDiffWorkbench
                      key={selectedWorkspace.id}
                      transport={transport}
                      workspaceId={selectedWorkspace.id}
                      isGitWorkspace={selectedWorkspace.kind === "worktree"}
                    />
                  </ErrorBoundary>
                ) : (
                  <div className="space-y-4">
                    <section className="rounded-xl border border-harpia-border bg-harpia-surface p-5">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div>
                          <h1 className="text-sm font-semibold text-harpia-text">
                            {selectedWorkspace.name}
                          </h1>
                          <p className="mt-0.5 font-mono text-xs text-harpia-muted">
                            {selectedWorkspace.path}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void toggleSleep(transport, selectedWorkspace)}
                            className="inline-flex items-center gap-1.5 rounded-md border border-harpia-border bg-harpia-elevated px-2.5 py-1.5 text-xs text-harpia-text hover:border-harpia-accent/60"
                          >
                            {selectedWorkspace.isSleeping ? (
                              <>
                                <Sun className="h-3.5 w-3.5 text-amber-400" />
                                Wake
                              </>
                            ) : (
                              <>
                                <Moon className="h-3.5 w-3.5 text-sky-400" />
                                Sleep
                              </>
                            )}
                          </button>
                          {!isRootWorkspace ? (
                            <button
                              type="button"
                              onClick={() => void archiveWorkspace(transport, selectedWorkspace.id)}
                              className="inline-flex items-center gap-1.5 rounded-md border border-red-500/40 bg-red-500/10 px-2.5 py-1.5 text-xs text-red-200 hover:bg-red-500/20"
                            >
                              <Archive className="h-3.5 w-3.5" />
                              Archive
                            </button>
                          ) : null}
                        </div>
                      </div>

                      {selectedGitStatus ? (
                        <div className="mt-4 grid gap-3 font-mono text-xs sm:grid-cols-4">
                          <InfoTile label="Branch" value={selectedGitStatus.branch || "detached"} />
                          <InfoTile label="Staged" value={String(selectedGitStatus.staged)} />
                          <InfoTile label="Unstaged" value={String(selectedGitStatus.unstaged)} />
                          <InfoTile label="Untracked" value={String(selectedGitStatus.untracked)} />
                        </div>
                      ) : selectedGitError ? (
                        <p className="mt-3 text-xs text-amber-300">{selectedGitError}</p>
                      ) : null}
                    </section>

                    <section className="rounded-xl border border-harpia-border bg-harpia-surface p-5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 text-sm font-semibold">
                          <HardDrive className="h-4 w-4 text-harpia-accent" />
                          Workspace Disk Footprint
                        </div>
                        <button
                          type="button"
                          onClick={() => void refreshSpaceReport(transport)}
                          className="rounded-md border border-harpia-border bg-harpia-elevated px-2.5 py-1 text-xs font-medium text-harpia-text hover:border-harpia-accent/60"
                        >
                          Scan Space
                        </button>
                      </div>
                      {spaceReport ? (
                        <div className="mt-4 grid gap-3 font-mono text-xs sm:grid-cols-3">
                          <InfoTile
                            label="Total Tracked"
                            value={formatBytes(spaceReport.totalBytes)}
                          />
                          <InfoTile
                            label="Reclaimable (Archived)"
                            value={formatBytes(spaceReport.reclaimableBytes)}
                          />
                          <InfoTile
                            label="Workspaces Scanned"
                            value={String(spaceReport.items.length)}
                          />
                        </div>
                      ) : (
                        <p className="mt-3 text-xs text-harpia-muted">
                          Click &quot;Scan Space&quot; to compute disk usage across active and
                          archived workspaces.
                        </p>
                      )}
                    </section>
                  </div>
                )
              ) : (
                isLoading ? (
                  <div className="py-12 text-center text-xs text-harpia-muted">
                    Loading workspaces...
                  </div>
                ) : (
                  <section className="rounded-xl border border-dashed border-harpia-border bg-harpia-surface p-8 text-center">
                    <FolderGit2 className="mx-auto h-8 w-8 text-harpia-accent" />
                    <h2 className="mt-3 text-sm font-semibold">No workspace selected</h2>
                    <p className="mt-1 text-xs text-harpia-muted">
                      Add a local Git repository or folder project from the sidebar to start creating
                      isolated worktrees.
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        clearError();
                        setAddProjectOpen(true);
                      }}
                      className="mt-4 inline-flex items-center gap-1.5 rounded-md bg-harpia-accent px-3.5 py-2 text-xs font-semibold text-white hover:bg-harpia-accent-hover"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Add Project
                    </button>
                  </section>
                )
              )
            ) : (
              /* Core Diagnostics View */
              <div className="space-y-4">
                <section className="grid gap-4 md:grid-cols-2">
                  <div className="flex flex-col justify-between rounded-xl border border-harpia-border bg-harpia-surface p-5">
                    <div>
                      <div className="flex items-center gap-2 text-sm font-semibold">
                        <Activity className="h-4 w-4 text-harpia-accent" />
                        Live Typed JSON-RPC Roundtrip
                      </div>
                      <p className="mt-1 text-xs text-harpia-muted">
                        Sends <code className="text-harpia-text">system.ping</code> over{" "}
                        <code className="text-harpia-text">HarpiaTransport</code> to Rust{" "}
                        <code className="text-harpia-text">harpia-core</code>.
                      </p>
                      {lastPing ? (
                        <div className="harpia-tabular mt-3 rounded-lg border border-harpia-border bg-harpia-bg p-3 font-mono text-xs">
                          <div className="text-emerald-400">
                            pong=true · {lastPing.latencyMs} ms · protocol v
                            {lastPing.result.protocolVersion}
                          </div>
                          <div className="mt-1 text-harpia-muted">echo: {lastPing.result.echo}</div>
                        </div>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() => void runPing(transport)}
                      className="mt-4 inline-flex w-fit items-center gap-2 rounded-md bg-harpia-accent px-3.5 py-2 text-xs font-semibold text-white hover:bg-harpia-accent-hover"
                    >
                      <Activity className="h-3.5 w-3.5" />
                      Ping Rust Core
                    </button>
                  </div>

                  <div className="flex flex-col justify-between rounded-xl border border-harpia-border bg-harpia-surface p-5">
                    <div>
                      <div className="flex items-center gap-2 text-sm font-semibold">
                        <Binary className="h-4 w-4 text-harpia-accent" />
                        8-Byte Multiplexed Binary Channel
                      </div>
                      <p className="mt-1 text-xs text-harpia-muted">
                        Encodes a binary frame (<code className="text-harpia-text">0x68</code>{" "}
                        header) in TS, decodes in Rust, and verifies byte-for-byte echo.
                      </p>
                      {lastBinaryEcho ? (
                        <div className="harpia-tabular mt-3 rounded-lg border border-harpia-border bg-harpia-bg p-3 font-mono text-xs">
                          <div
                            className={lastBinaryEcho.matched ? "text-emerald-400" : "text-red-400"}
                          >
                            {lastBinaryEcho.matched ? "byte-exact match" : "mismatch"} · ch#
                            {lastBinaryEcho.channelId} · {lastBinaryEcho.latencyMs} ms
                          </div>
                          <div className="mt-1 truncate text-harpia-muted">
                            payload: {lastBinaryEcho.receivedText}
                          </div>
                        </div>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      onClick={() => void runBinaryEcho(transport)}
                      className="mt-4 inline-flex w-fit items-center gap-2 rounded-md border border-harpia-border bg-harpia-elevated px-3.5 py-2 text-xs font-semibold text-harpia-text hover:border-harpia-accent/60"
                    >
                      <Binary className="h-3.5 w-3.5 text-harpia-accent" />
                      Test Binary Frame Echo
                    </button>
                  </div>
                </section>

                <section className="rounded-xl border border-harpia-border bg-harpia-surface p-5">
                  <div className="mb-4 flex items-center gap-2 text-sm font-semibold">
                    <Cpu className="h-4 w-4 text-harpia-accent" />
                    Runtime &amp; 3-Channel Isolation Identity
                  </div>
                  {systemInfo ? (
                    <div className="grid gap-3 font-mono text-xs sm:grid-cols-2 lg:grid-cols-3">
                      <InfoTile label="Channel" value={systemInfo.channel} />
                      <InfoTile label="Bundle Identifier" value={systemInfo.identifier} />
                      <InfoTile
                        label="Version / Protocol"
                        value={`v${systemInfo.appVersion} / v${systemInfo.protocolVersion}`}
                      />
                      <InfoTile
                        label="Host OS / Arch"
                        value={`${systemInfo.os} / ${systemInfo.arch}`}
                      />
                      <InfoTile label="Core PID" value={String(systemInfo.pid)} />
                      <InfoTile label="Instance Data Dir" value={systemInfo.instanceDir} />
                    </div>
                  ) : (
                    <div className="text-xs text-harpia-muted">Connecting to Harpia core...</div>
                  )}
                </section>

                <section className="rounded-xl border border-harpia-border bg-harpia-surface p-5">
                  <div className="mb-3 flex items-center gap-2 text-sm font-semibold">
                    <FolderKanban className="h-4 w-4 text-harpia-accent" />
                    Linked Rust Workspace Subsystems
                  </div>
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    {(systemInfo?.subsystems ?? []).map((sub) => (
                      <div
                        key={sub.name}
                        className="flex items-start gap-2.5 rounded-lg border border-harpia-border bg-harpia-bg px-3.5 py-2.5"
                      >
                        {sub.ready ? (
                          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                        ) : (
                          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                        )}
                        <div>
                          <div className="font-mono text-xs font-semibold text-harpia-text">
                            {sub.name}
                          </div>
                          <div className="mt-0.5 text-xs text-harpia-muted">{sub.detail}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              </div>
            )}
          </main>
        </div>

        {/* Right Activity Sidebar */}
        {rightSidebarOpen ? (
          <RightSidebar
            transport={transport}
            workspace={selectedWorkspace}
            width={rightSidebarWidth}
            activeTab={rightSidebarTab}
            activityPosition={rightSidebarActivityPosition}
            onChangeTab={(tab) => setRightSidebarTab(tab, transport)}
            onChangeActivityPosition={(pos) =>
              patchLayout({ rightSidebarActivityPosition: pos }, transport)
            }
            onResizeWidth={(w) => patchLayout({ rightSidebarWidth: w }, transport)}
            onClose={() => toggleRightSidebar(transport)}
            onOpenFileInEditor={() => {
              setActiveView("workspace");
              setActiveWorkbenchTab("editor");
            }}
          />
        ) : null}
      </div>

      {/* Bottom Status Bar */}
      <StatusBar
        transport={transport}
        channel={channel}
        selectedWorkspace={selectedWorkspace}
        selectedGitStatus={selectedGitStatus}
        visibility={statusBarVisibility}
        onToggleWidget={toggleStatusBarWidget}
        onOpenSettings={(tab) => openSettings(tab)}
      />

      {/* Quick Open File Finder (Ctrl/Cmd+P) */}
      <QuickOpenModal
        open={quickOpenVisible}
        onOpenChange={setQuickOpenVisible}
        transport={transport}
        workspace={selectedWorkspace}
        onSelectFile={() => {
          setActiveView("workspace");
          setActiveWorkbenchTab("editor");
        }}
      />

      {/* Setup Guide & Onboarding */}
      <SetupGuideModal
        open={setupGuideOpen}
        onOpenChange={setSetupGuideOpen}
        transport={transport}
        projectCount={projects.length}
        onAddProject={() => {
          clearError();
          setAddProjectOpen(true);
        }}
      />

      {/* Workspace Cleanup Dialog */}
      <WorkspaceCleanupDialog
        open={cleanupDialogOpen}
        onOpenChange={setCleanupDialogOpen}
        transport={transport}
        onCleaned={() => void refreshAll(transport)}
      />

      {/* Zoom Overlay & Toast Stack */}
      <ZoomOverlay zoomPercent={appearancePrefs.zoomPercent} />
      <Toaster />

      {/* Agent Notification Banner */}
      {agentControl.lastNotification ? (
        <div
          role="status"
          className="fixed bottom-12 right-4 z-[90] max-w-sm rounded-md border border-[#D9531E]/50 bg-[#0F1115] px-4 py-3 text-xs text-white shadow-xl"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="font-semibold text-white">{agentControl.lastNotification.title}</div>
              <div className="mt-0.5 text-zinc-300">{agentControl.lastNotification.message}</div>
            </div>
            <button
              type="button"
              onClick={agentControl.dismissNotification}
              className="rounded px-1.5 py-0.5 text-zinc-400 hover:bg-white/10 hover:text-white"
            >
              ×
            </button>
          </div>
        </div>
      ) : null}

      {/* Human-in-the-Loop 2FA Security Approval Modal */}
      <ApprovalModal
        request={agentControl.activeApproval}
        queueCount={agentControl.pendingApprovals.length}
        onResolve={agentControl.resolveApproval}
      />

      {/* Universal Command Palette */}
      <CommandPalette
        open={commandPaletteOpen}
        mode={commandPaletteMode}
        projects={projects}
        workspaces={workspaces}
        selectedWorkspaceId={selectedWorkspaceId}
        sidebarOpen={sidebarOpen}
        appRailVisible={appRailVisible}
        onClose={closeCommandPalette}
        onSelectWorkspace={setSelectedWorkspaceId}
        onSelectWorkbenchTab={setActiveWorkbenchTab}
        onOpenDashboard={() => setActiveView("dashboard")}
        onOpenDiagnostics={() => setActiveView("diagnostics")}
        onOpenSettings={openSettings}
        onOpenAddProject={() => {
          clearError();
          setAddProjectOpen(true);
        }}
        onToggleSidebar={() => setSidebarOpen(!sidebarOpen)}
        onToggleAppRail={() => setAppRailVisible(!appRailVisible)}
        onOpenLicenses={() => setLicensesOpen(true)}
      />

      {/* Unified Settings Suite */}
      <SettingsModal
        open={settingsOpen}
        activeTab={settingsTab}
        transport={transport}
        thirdPartyLicensesText={thirdPartyLicensesText}
        appRailVisible={appRailVisible}
        sidebarOpen={sidebarOpen}
        sidebarWidth={sidebarWidth}
        locale={locale}
        statusBarVisibility={statusBarVisibility}
        onSelectTab={setSettingsTab}
        onClose={closeSettings}
        onSetAppRailVisible={setAppRailVisible}
        onSetSidebarOpen={setSidebarOpen}
        onSetSidebarWidth={setSidebarWidth}
        onSetLocale={setLocale}
        onToggleStatusBarWidget={toggleStatusBarWidget}
      />

      {/* Add Project Modal */}
      {addProjectOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setAddProjectOpen(false);
          }}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="harpia-add-project-title"
            onSubmit={(e) => void handleAddProjectSubmit(e)}
            className="harpia-modal-surface w-full max-w-md rounded-xl border border-harpia-border bg-harpia-surface p-5 shadow-2xl"
          >
            <div className="mb-4 flex items-center justify-between">
              <h2 id="harpia-add-project-title" className="text-sm font-semibold">
                Add Local Project
              </h2>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setAddProjectOpen(false)}
                className="rounded p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3">
              <div>
                <label
                  htmlFor="harpia-project-path"
                  className="mb-1 block text-xs text-harpia-muted"
                >
                  Repository or Folder Path
                </label>
                <input
                  id="harpia-project-path"
                  type="text"
                  required
                  value={projectPathInput}
                  onChange={(e) => setProjectPathInput(e.target.value)}
                  placeholder="/home/jpster/repos/harpia"
                  className="w-full rounded-md border border-harpia-border bg-harpia-bg px-3 py-2 font-mono text-xs text-harpia-text focus:border-harpia-accent"
                />
              </div>
              <div>
                <label
                  htmlFor="harpia-project-name"
                  className="mb-1 block text-xs text-harpia-muted"
                >
                  Display Name (optional)
                </label>
                <input
                  id="harpia-project-name"
                  type="text"
                  value={projectNameInput}
                  onChange={(e) => setProjectNameInput(e.target.value)}
                  placeholder="harpia"
                  className="w-full rounded-md border border-harpia-border bg-harpia-bg px-3 py-2 text-xs text-harpia-text focus:border-harpia-accent"
                />
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setAddProjectOpen(false)}
                className="rounded-md border border-harpia-border bg-harpia-elevated px-3 py-1.5 text-xs text-harpia-muted hover:text-harpia-text"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isMutating}
                className="rounded-md bg-harpia-accent px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-harpia-accent-hover disabled:opacity-50"
              >
                {isMutating ? "Adding..." : "Add Project"}
              </button>
            </div>
            {error ? (
              <p className="mt-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                {error}
              </p>
            ) : null}
          </form>
        </div>
      ) : null}

      {/* New Worktree / Workspace Modal */}
      {newWsProject ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setNewWsProject(null);
          }}
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-labelledby="harpia-new-ws-title"
            onSubmit={(e) => void handleCreateWorkspaceSubmit(e)}
            className="harpia-modal-surface w-full max-w-md rounded-xl border border-harpia-border bg-harpia-surface p-5 shadow-2xl"
          >
            <div className="mb-4 flex items-center justify-between">
              <h2 id="harpia-new-ws-title" className="text-sm font-semibold">
                New {newWsProject.kind === "git" ? "Git Worktree" : "Folder Workspace"} in{" "}
                {newWsProject.name}
              </h2>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setNewWsProject(null)}
                className="rounded p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3">
              <div>
                <label htmlFor="harpia-ws-name" className="mb-1 block text-xs text-harpia-muted">
                  Workspace Name
                </label>
                <input
                  id="harpia-ws-name"
                  type="text"
                  required
                  value={wsNameInput}
                  onChange={(e) => setWsNameInput(e.target.value)}
                  placeholder="feat-pty-engine"
                  className="w-full rounded-md border border-harpia-border bg-harpia-bg px-3 py-2 text-xs text-harpia-text focus:border-harpia-accent"
                />
              </div>
              {newWsProject.kind === "git" ? (
                <>
                  <div>
                    <label
                      htmlFor="harpia-ws-branch"
                      className="mb-1 block text-xs text-harpia-muted"
                    >
                      Branch Name (optional)
                    </label>
                    <input
                      id="harpia-ws-branch"
                      type="text"
                      value={wsBranchInput}
                      onChange={(e) => setWsBranchInput(e.target.value)}
                      placeholder="feat/pty-engine"
                      className="w-full rounded-md border border-harpia-border bg-harpia-bg px-3 py-2 font-mono text-xs text-harpia-text focus:border-harpia-accent"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="harpia-ws-base"
                      className="mb-1 block text-xs text-harpia-muted"
                    >
                      Base Ref (optional, defaults to current branch)
                    </label>
                    <input
                      id="harpia-ws-base"
                      type="text"
                      value={wsBaseInput}
                      onChange={(e) => setWsBaseInput(e.target.value)}
                      placeholder="main"
                      className="w-full rounded-md border border-harpia-border bg-harpia-bg px-3 py-2 font-mono text-xs text-harpia-text focus:border-harpia-accent"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="harpia-ws-sparse"
                      className="mb-1 block text-xs text-harpia-muted"
                    >
                      Sparse Checkout Paths (optional, comma-separated)
                    </label>
                    <input
                      id="harpia-ws-sparse"
                      type="text"
                      value={wsSparseInput}
                      onChange={(e) => setWsSparseInput(e.target.value)}
                      placeholder="crates/harpia-core, packages/ui"
                      className="w-full rounded-md border border-harpia-border bg-harpia-bg px-3 py-2 font-mono text-xs text-harpia-text focus:border-harpia-accent"
                    />
                  </div>
                </>
              ) : null}
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setNewWsProject(null)}
                className="rounded-md border border-harpia-border bg-harpia-elevated px-3 py-1.5 text-xs text-harpia-muted hover:text-harpia-text"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isMutating}
                className="rounded-md bg-harpia-accent px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-harpia-accent-hover disabled:opacity-50"
              >
                {isMutating ? "Creating..." : "Create"}
              </button>
            </div>
            {error ? (
              <p className="mt-3 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                {error}
              </p>
            ) : null}
          </form>
        </div>
      ) : null}

      {/* Open Source Licenses Modal */}
      {licensesOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setLicensesOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="harpia-licenses-title"
            className="harpia-modal-surface flex max-h-[80vh] w-full max-w-2xl flex-col rounded-xl border border-harpia-border bg-harpia-surface shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-harpia-border px-5 py-3">
              <div
                id="harpia-licenses-title"
                className="flex items-center gap-2 text-sm font-semibold"
              >
                <Scale className="h-4 w-4 text-harpia-accent" />
                Open Source Licenses
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setLicensesOpen(false)}
                className="rounded p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <pre className="flex-1 overflow-auto whitespace-pre-wrap p-5 font-mono text-xs leading-relaxed text-harpia-muted">
              {thirdPartyLicensesText ??
                "See THIRD_PARTY_LICENSES.md in the Harpia Studio repository."}
            </pre>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function RailButton({
  active,
  label,
  icon: Icon,
  onClick,
}: {
  active: boolean;
  label: string;
  icon: typeof Terminal;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={`flex h-9 w-9 items-center justify-center rounded-lg ${
        active
          ? "bg-harpia-accent/15 text-harpia-accent ring-1 ring-harpia-accent/40"
          : "text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
      }`}
    >
      <Icon className="h-4 w-4" />
    </button>
  );
}

function InfoTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-harpia-border bg-harpia-bg px-3 py-2">
      <div className="text-[10px] uppercase tracking-wider text-harpia-muted">{label}</div>
      <div className="harpia-tabular mt-1 truncate text-harpia-text" title={value}>
        {value}
      </div>
    </div>
  );
}
