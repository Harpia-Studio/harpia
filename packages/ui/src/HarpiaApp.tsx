import { useEffect, useState } from "react";
import {
  Activity,
  Archive,
  Binary,
  CheckCircle2,
  Cpu,
  Folder,
  FolderGit2,
  FolderKanban,
  GitBranch,
  HardDrive,
  Moon,
  Pin,
  Plus,
  RefreshCw,
  RotateCcw,
  Scale,
  Server,
  Sun,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import type { AppChannel, HarpiaTransport, ProjectRecord, WorkspaceRecord } from "@harpia/protocol";
import { useHarpiaStore } from "./store/useHarpiaStore";
import { TerminalWorkbench } from "./terminal/TerminalWorkbench";
import { CodeAndDiffWorkbench } from "./editor/CodeAndDiffWorkbench";
import { AgentChatWorkbench } from "./chat/AgentChatWorkbench";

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
    gitStatusById,
    gitStatusErrorById,
    spaceReport,
    activeView,
    lastPing,
    lastBinaryEcho,
    error,
    isLoading,
    isMutating,
    licensesOpen,
    clearError,
    setActiveView,
    setSelectedWorkspaceId,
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

  useEffect(() => {
    resetForTransport();
    void refreshAll(transport);
  }, [resetForTransport, refreshAll, transport]);

  useEffect(() => {
    if (!selectedWorkspaceId) return;
    void refreshGitStatus(transport, selectedWorkspaceId);
  }, [selectedWorkspaceId, refreshGitStatus, transport]);

  useEffect(() => {
    const anyModal = licensesOpen || addProjectOpen || newWsProject !== null;
    if (!anyModal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setLicensesOpen(false);
        setAddProjectOpen(false);
        setNewWsProject(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [licensesOpen, addProjectOpen, newWsProject, setLicensesOpen]);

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
    <div className="flex h-full bg-harpia-bg text-harpia-text">
      {/* Left Sidebar: Projects, Workspaces & Recently Deleted */}
      <aside className="flex w-72 shrink-0 flex-col border-r border-harpia-border bg-[#12151b]">
        <div className="flex items-center justify-between border-b border-harpia-border px-4 py-3">
          <div className="flex items-center gap-2">
            <div className="flex h-7 w-7 items-center justify-center rounded-md bg-harpia-accent/15 text-harpia-accent ring-1 ring-harpia-accent/35">
              <Terminal className="h-3.5 w-3.5" />
            </div>
            <span className="text-sm font-semibold tracking-wide">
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
            className="inline-flex items-center gap-1 rounded-md bg-harpia-accent px-2 py-1 text-[11px] font-semibold text-white transition hover:bg-harpia-accent-hover"
          >
            <Plus className="h-3 w-3" />
            Project
          </button>
        </div>

        {/* Projects & Worktrees List */}
        <div className="flex-1 overflow-auto p-3">
          {projects.length === 0 ? (
            <div className="rounded-lg border border-dashed border-harpia-border p-4 text-center">
              <p className="text-xs font-medium text-harpia-text">No projects yet</p>
              <p className="mt-1 text-[11px] text-harpia-muted">
                Add a local Git repository or folder to create isolated worktrees.
              </p>
              <button
                type="button"
                onClick={() => setAddProjectOpen(true)}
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
                    <div className="mb-1.5 flex items-center justify-between px-1">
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
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => setNewWsProject(proj)}
                          title="New Worktree / Workspace"
                          className="rounded p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
                        >
                          <Plus className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void removeProject(transport, proj.id)}
                          title="Remove Project from Harpia"
                          className="rounded p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-red-400"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    </div>

                    <div className="space-y-1">
                      {projWorkspaces.map((ws) => {
                        const isSelected =
                          activeView === "workspace" && selectedWorkspaceId === ws.id;
                        return (
                          <button
                            key={ws.id}
                            type="button"
                            onClick={() => setSelectedWorkspaceId(ws.id)}
                            className={`flex w-full items-center justify-between rounded-md px-2.5 py-2 text-left text-xs transition ${
                              isSelected
                                ? "bg-harpia-elevated text-harpia-text ring-1 ring-harpia-accent/50"
                                : "text-harpia-muted hover:bg-harpia-surface hover:text-harpia-text"
                            }`}
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <GitBranch className="h-3.5 w-3.5 shrink-0 text-harpia-accent/80" />
                              <div className="min-w-0">
                                <div className="truncate font-medium">
                                  {ws.displayName ?? ws.name}
                                </div>
                                {ws.branch ? (
                                  <div className="truncate font-mono text-[10px] text-harpia-muted">
                                    {ws.branch}
                                  </div>
                                ) : null}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              {ws.isPinned ? <Pin className="h-3 w-3 text-harpia-accent" /> : null}
                              {ws.isSleeping ? <Moon className="h-3 w-3 text-sky-400" /> : null}
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Recently Deleted Workspaces Drawer */}
        <div className="border-t border-harpia-border p-2.5">
          <button
            type="button"
            onClick={() => setTrashOpen((v) => !v)}
            className="flex w-full items-center justify-between rounded-md px-2 py-1.5 text-xs text-harpia-muted hover:bg-harpia-surface hover:text-harpia-text"
          >
            <span className="inline-flex items-center gap-1.5">
              <Trash2 className="h-3.5 w-3.5" />
              Recently Deleted
            </span>
            <span className="rounded bg-harpia-elevated px-1.5 py-0.5 font-mono text-[10px]">
              {deletedWorkspaces.length}
            </span>
          </button>

          {trashOpen && deletedWorkspaces.length > 0 ? (
            <div className="mt-2 max-h-40 space-y-1 overflow-auto">
              {deletedWorkspaces.map((ws) => (
                <div
                  key={ws.id}
                  className="flex items-center justify-between rounded-md border border-harpia-border bg-harpia-surface px-2 py-1.5 text-[11px]"
                >
                  <span className="truncate text-harpia-muted">{ws.displayName ?? ws.name}</span>
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => void restoreWorkspace(transport, ws.id)}
                      title="Restore Workspace"
                      className="rounded p-1 text-emerald-400 hover:bg-harpia-elevated"
                    >
                      <RotateCcw className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      disabled={isMutating}
                      onClick={() => {
                        void (async () => {
                          const isForce = confirmForceDeleteId === ws.id;
                          const ok = await deleteWorkspacePermanent(transport, ws.id, isForce);
                          if (ok) {
                            setConfirmForceDeleteId(null);
                          } else {
                            setConfirmForceDeleteId(ws.id);
                          }
                        })();
                      }}
                      title={
                        confirmForceDeleteId === ws.id
                          ? "Click again to Force Delete (has uncommitted changes)"
                          : "Delete Permanently"
                      }
                      className={`rounded px-1.5 py-1 text-[10px] font-semibold hover:bg-harpia-elevated disabled:opacity-40 ${
                        confirmForceDeleteId === ws.id
                          ? "bg-red-500/20 text-red-300"
                          : "text-red-400"
                      }`}
                    >
                      {confirmForceDeleteId === ws.id ? "Force" : <X className="h-3 w-3" />}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : null}

          <button
            type="button"
            onClick={() => setActiveView("diagnostics")}
            className={`mt-1.5 flex w-full items-center gap-1.5 rounded-md px-2 py-1.5 text-xs transition ${
              activeView === "diagnostics"
                ? "bg-harpia-elevated text-harpia-text"
                : "text-harpia-muted hover:bg-harpia-surface hover:text-harpia-text"
            }`}
          >
            <Cpu className="h-3.5 w-3.5 text-harpia-accent" />
            Runtime & Diagnostics
          </button>
        </div>
      </aside>

      {/* Main Workbench */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center justify-between border-b border-harpia-border bg-harpia-surface px-5 py-3">
          <div className="min-w-0">
            <h1 className="truncate text-sm font-semibold">
              {activeView === "workspace" && selectedWorkspace
                ? `${selectedProject?.name ?? "Workspace"} / ${selectedWorkspace.displayName ?? selectedWorkspace.name}`
                : "Runtime & System Diagnostics"}
            </h1>
            <p className="truncate font-mono text-[11px] text-harpia-muted">
              {activeView === "workspace" && selectedWorkspace
                ? selectedWorkspace.path
                : "Rust-powered Agent Development Environment · Milestone 1"}
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-md border border-harpia-border bg-harpia-elevated px-2.5 py-1 font-mono text-xs text-harpia-muted">
              <Server className="h-3.5 w-3.5 text-harpia-accent" />
              {transport.endpointLabel}
            </span>
            <button
              type="button"
              onClick={() => {
                void refreshAll(transport).then(() => {
                  const id = useHarpiaStore.getState().selectedWorkspaceId;
                  if (id) void refreshGitStatus(transport, id);
                });
              }}
              disabled={isLoading}
              className="inline-flex items-center gap-1.5 rounded-md border border-harpia-border bg-harpia-elevated px-2.5 py-1 text-xs font-medium text-harpia-text hover:border-harpia-accent/60 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${isLoading ? "animate-spin" : ""}`} />
              Refresh
            </button>
            <button
              type="button"
              onClick={() => setLicensesOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-md border border-harpia-border bg-harpia-elevated px-2.5 py-1 text-xs font-medium text-harpia-muted hover:text-harpia-text"
            >
              <Scale className="h-3.5 w-3.5" />
              Licenses
            </button>
          </div>
        </header>

        <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col gap-5 overflow-auto p-6">
          {error ? (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200">
              <span>
                <strong>Error:</strong> {error}
              </span>
              <button
                type="button"
                aria-label="Dismiss error"
                onClick={clearError}
                className="rounded p-1 text-red-200/80 hover:bg-red-500/20 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : null}

          {activeView === "workspace" ? (
            selectedWorkspace ? (
            <>
              {/* Workspace Action Bar & Metadata */}
              <section className="rounded-xl border border-harpia-border bg-harpia-surface p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2 text-sm font-semibold">
                    <GitBranch className="h-4 w-4 text-harpia-accent" />
                    Workspace Overview
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={isMutating}
                      onClick={() => void togglePin(transport, selectedWorkspace)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-harpia-border bg-harpia-elevated px-2.5 py-1.5 text-xs font-medium hover:border-harpia-accent/60 disabled:opacity-50"
                    >
                      <Pin className="h-3.5 w-3.5 text-harpia-accent" />
                      {selectedWorkspace.isPinned ? "Unpin" : "Pin"}
                    </button>
                    <button
                      type="button"
                      disabled={isMutating}
                      onClick={() => void toggleSleep(transport, selectedWorkspace)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-harpia-border bg-harpia-elevated px-2.5 py-1.5 text-xs font-medium hover:border-harpia-accent/60 disabled:opacity-50"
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
                        disabled={isMutating}
                        onClick={() => void archiveWorkspace(transport, selectedWorkspace.id)}
                        className="inline-flex items-center gap-1.5 rounded-md border border-harpia-border bg-harpia-elevated px-2.5 py-1.5 text-xs font-medium text-amber-300 hover:border-amber-400/60 disabled:opacity-50"
                      >
                        <Archive className="h-3.5 w-3.5" />
                        Archive
                      </button>
                    ) : null}
                  </div>
                </div>

                <div className="mt-4 grid gap-3 font-mono text-xs sm:grid-cols-2 lg:grid-cols-3">
                  <InfoTile label="Kind" value={selectedWorkspace.kind} />
                  <InfoTile label="Branch" value={selectedWorkspace.branch ?? "(none)"} />
                  <InfoTile label="Base Ref" value={selectedWorkspace.baseRef ?? "(root)"} />
                  <InfoTile
                    label="State"
                    value={selectedWorkspace.isSleeping ? "sleeping" : "active"}
                  />
                  <InfoTile label="Path" value={selectedWorkspace.path} />
                  <InfoTile label="Workspace ID" value={selectedWorkspace.id.slice(0, 12)} />
                </div>
              </section>

              {/* Live Git Status */}
              {selectedWorkspace.kind === "worktree" ? (
                <section className="rounded-xl border border-harpia-border bg-harpia-surface p-5">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2 text-sm font-semibold">
                      <Activity className="h-4 w-4 text-harpia-accent" />
                      Live Git Status (Porcelain v2)
                    </div>
                    <button
                      type="button"
                      onClick={() => void refreshGitStatus(transport, selectedWorkspace.id)}
                      className="inline-flex items-center gap-1.5 rounded-md border border-harpia-border bg-harpia-elevated px-2.5 py-1 text-xs hover:border-harpia-accent/60"
                    >
                      <RefreshCw className="h-3 w-3" />
                      Refresh Git
                    </button>
                  </div>

                  {selectedGitStatus ? (
                    <div className="mt-4 grid gap-3 font-mono text-xs sm:grid-cols-3 lg:grid-cols-6">
                      <InfoTile
                        label="Tree"
                        value={selectedGitStatus.dirty ? "dirty" : "clean"}
                      />
                      <InfoTile label="Staged" value={String(selectedGitStatus.staged)} />
                      <InfoTile label="Unstaged" value={String(selectedGitStatus.unstaged)} />
                      <InfoTile label="Untracked" value={String(selectedGitStatus.untracked)} />
                      <InfoTile label="Ahead" value={`+${selectedGitStatus.ahead}`} />
                      <InfoTile label="Behind" value={`-${selectedGitStatus.behind}`} />
                    </div>
                  ) : selectedGitError ? (
                    <p className="mt-3 text-xs text-red-300">{selectedGitError}</p>
                  ) : (
                    <p className="mt-3 text-xs text-harpia-muted">Loading git status...</p>
                  )}
                </section>
              ) : null}

              {/* Multi-Agent Engine, Native Chat Journal, Checkpoints & Artifacts */}
              <section className="flex h-[540px] flex-col rounded-xl border border-harpia-border bg-harpia-surface p-4">
                <AgentChatWorkbench
                  key={`chat-${selectedWorkspace.id}`}
                  transport={transport}
                  workspaceId={selectedWorkspace.id}
                  isGitWorkspace={selectedWorkspace.kind === "worktree"}
                  isSleeping={selectedWorkspace.isSleeping}
                  onCheckpointRestored={() => void refreshGitStatus(transport, selectedWorkspace.id)}
                />
              </section>

              {/* Code Editor, Diff Review, Git Graph & Ripgrep Search */}
              <CodeAndDiffWorkbench
                key={`editor-${selectedWorkspace.id}`}
                transport={transport}
                workspaceId={selectedWorkspace.id}
                isGitWorkspace={selectedWorkspace.kind === "worktree"}
              />

              {/* Native PTY Workbench (xterm.js + Split Panes) */}
              <TerminalWorkbench
                key={selectedWorkspace.id}
                transport={transport}
                workspaceId={selectedWorkspace.id}
                workspacePath={selectedWorkspace.path}
              />

              {/* Disk Space Analysis */}
              <section className="rounded-xl border border-harpia-border bg-harpia-surface p-5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-sm font-semibold">
                    <HardDrive className="h-4 w-4 text-harpia-accent" />
                    Workspace Disk Space Analysis
                  </div>
                  <button
                    type="button"
                    onClick={() => void refreshSpaceReport(transport)}
                    className="inline-flex items-center gap-1.5 rounded-md border border-harpia-border bg-harpia-elevated px-2.5 py-1 text-xs hover:border-harpia-accent/60"
                  >
                    Scan Space
                  </button>
                </div>
                {spaceReport ? (
                  <div className="mt-4 grid gap-3 font-mono text-xs sm:grid-cols-3">
                    <InfoTile label="Total Tracked" value={formatBytes(spaceReport.totalBytes)} />
                    <InfoTile
                      label="Reclaimable (Archived)"
                      value={formatBytes(spaceReport.reclaimableBytes)}
                    />
                    <InfoTile label="Workspaces Scanned" value={String(spaceReport.items.length)} />
                  </div>
                ) : (
                  <p className="mt-3 text-xs text-harpia-muted">
                    Click &quot;Scan Space&quot; to compute disk usage across active and archived
                    workspaces.
                  </p>
                )}
              </section>
            </>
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
                  onClick={() => setAddProjectOpen(true)}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-md bg-harpia-accent px-3.5 py-2 text-xs font-semibold text-white hover:bg-harpia-accent-hover"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add Project
                </button>
              </section>
            )
          ) : (
            /* Diagnostics & Protocol Verification View */
            <>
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
                      <div className="mt-3 rounded-lg border border-harpia-border bg-harpia-bg p-3 font-mono text-xs">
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
                    className="mt-4 inline-flex w-fit items-center gap-2 rounded-md bg-harpia-accent px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-harpia-accent-hover"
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
                      Encodes a binary frame (<code className="text-harpia-text">0x68</code> header)
                      in TS, decodes in Rust, and verifies byte-for-byte echo.
                    </p>
                    {lastBinaryEcho ? (
                      <div className="mt-3 rounded-lg border border-harpia-border bg-harpia-bg p-3 font-mono text-xs">
                        <div className={lastBinaryEcho.matched ? "text-emerald-400" : "text-red-400"}>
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
                    className="mt-4 inline-flex w-fit items-center gap-2 rounded-md border border-harpia-border bg-harpia-elevated px-3.5 py-2 text-xs font-semibold text-harpia-text transition hover:border-harpia-accent/60"
                  >
                    <Binary className="h-3.5 w-3.5 text-harpia-accent" />
                    Test Binary Frame Echo
                  </button>
                </div>
              </section>

              <section className="rounded-xl border border-harpia-border bg-harpia-surface p-5">
                <div className="mb-4 flex items-center gap-2 text-sm font-semibold">
                  <Cpu className="h-4 w-4 text-harpia-accent" />
                  Runtime & 3-Channel Isolation Identity
                </div>
                {systemInfo ? (
                  <div className="grid gap-3 font-mono text-xs sm:grid-cols-2 lg:grid-cols-3">
                    <InfoTile label="Channel" value={systemInfo.channel} />
                    <InfoTile label="Bundle Identifier" value={systemInfo.identifier} />
                    <InfoTile
                      label="Version / Protocol"
                      value={`v${systemInfo.appVersion} / v${systemInfo.protocolVersion}`}
                    />
                    <InfoTile label="Host OS / Arch" value={`${systemInfo.os} / ${systemInfo.arch}`} />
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
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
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
            </>
          )}
        </main>

        <footer className="flex items-center justify-between border-t border-harpia-border bg-harpia-surface px-5 py-2 text-[11px] text-harpia-muted">
          <span>Harpia Studio · getharpia.dev</span>
          <span>A product of Joao Pster (JOAO PEDRO VIANA FREITAS LTDA)</span>
        </footer>
      </div>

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
            className="w-full max-w-md rounded-xl border border-harpia-border bg-harpia-surface p-5 shadow-2xl"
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
                <label className="mb-1 block text-xs text-harpia-muted">
                  Repository or Folder Path
                </label>
                <input
                  type="text"
                  required
                  value={projectPathInput}
                  onChange={(e) => setProjectPathInput(e.target.value)}
                  placeholder="/home/jpster/repos/harpia"
                  className="w-full rounded-md border border-harpia-border bg-harpia-bg px-3 py-2 font-mono text-xs text-harpia-text outline-none focus:border-harpia-accent"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-harpia-muted">
                  Display Name (optional)
                </label>
                <input
                  type="text"
                  value={projectNameInput}
                  onChange={(e) => setProjectNameInput(e.target.value)}
                  placeholder="harpia"
                  className="w-full rounded-md border border-harpia-border bg-harpia-bg px-3 py-2 text-xs text-harpia-text outline-none focus:border-harpia-accent"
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
            className="w-full max-w-md rounded-xl border border-harpia-border bg-harpia-surface p-5 shadow-2xl"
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
                <label className="mb-1 block text-xs text-harpia-muted">Workspace Name</label>
                <input
                  type="text"
                  required
                  value={wsNameInput}
                  onChange={(e) => setWsNameInput(e.target.value)}
                  placeholder="feat-pty-engine"
                  className="w-full rounded-md border border-harpia-border bg-harpia-bg px-3 py-2 text-xs text-harpia-text outline-none focus:border-harpia-accent"
                />
              </div>
              {newWsProject.kind === "git" ? (
                <>
                  <div>
                    <label className="mb-1 block text-xs text-harpia-muted">
                      Branch Name (optional)
                    </label>
                    <input
                      type="text"
                      value={wsBranchInput}
                      onChange={(e) => setWsBranchInput(e.target.value)}
                      placeholder="feat/pty-engine"
                      className="w-full rounded-md border border-harpia-border bg-harpia-bg px-3 py-2 font-mono text-xs text-harpia-text outline-none focus:border-harpia-accent"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-harpia-muted">
                      Base Ref (optional, defaults to current branch)
                    </label>
                    <input
                      type="text"
                      value={wsBaseInput}
                      onChange={(e) => setWsBaseInput(e.target.value)}
                      placeholder="main"
                      className="w-full rounded-md border border-harpia-border bg-harpia-bg px-3 py-2 font-mono text-xs text-harpia-text outline-none focus:border-harpia-accent"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-harpia-muted">
                      Sparse Checkout Paths (optional, comma-separated)
                    </label>
                    <input
                      type="text"
                      value={wsSparseInput}
                      onChange={(e) => setWsSparseInput(e.target.value)}
                      placeholder="crates/harpia-core, packages/ui"
                      className="w-full rounded-md border border-harpia-border bg-harpia-bg px-3 py-2 font-mono text-xs text-harpia-text outline-none focus:border-harpia-accent"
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
            className="flex max-h-[80vh] w-full max-w-2xl flex-col rounded-xl border border-harpia-border bg-harpia-surface shadow-2xl"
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

function InfoTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-harpia-border bg-harpia-bg px-3 py-2">
      <div className="text-[10px] uppercase tracking-wider text-harpia-muted">{label}</div>
      <div className="mt-1 truncate text-harpia-text" title={value}>
        {value}
      </div>
    </div>
  );
}
