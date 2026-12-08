import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Bot,
  Code2,
  FolderGit2,
  GitBranch,
  LayoutGrid,
  MessageSquare,
  PanelLeft,
  Plus,
  Scale,
  Search,
  Settings,
  Shield,
  Stethoscope,
  Terminal,
  X,
} from "lucide-react";
import type { ProjectRecord, WorkspaceRecord } from "@harpia/protocol";
import type { SettingsTabId, WorkbenchTab } from "../store/useHarpiaStore";

export interface CommandPaletteProps {
  open: boolean;
  mode: "all" | "workspaces";
  projects: ProjectRecord[];
  workspaces: WorkspaceRecord[];
  selectedWorkspaceId: string | null;
  sidebarOpen: boolean;
  appRailVisible: boolean;
  onClose: () => void;
  onSelectWorkspace: (workspaceId: string) => void;
  onSelectWorkbenchTab: (tab: WorkbenchTab) => void;
  onOpenDashboard: () => void;
  onOpenDiagnostics: () => void;
  onOpenSettings: (tab?: SettingsTabId) => void;
  onOpenAddProject: () => void;
  onToggleSidebar: () => void;
  onToggleAppRail: () => void;
  onOpenLicenses: () => void;
}

interface PaletteItem {
  id: string;
  group: "Workspaces" | "Navigation" | "Settings" | "Actions";
  label: string;
  subtitle?: string;
  shortcut?: string;
  icon: typeof Search;
  run: () => void;
}

export function CommandPalette({
  open,
  mode,
  projects,
  workspaces,
  selectedWorkspaceId,
  sidebarOpen,
  appRailVisible,
  onClose,
  onSelectWorkspace,
  onSelectWorkbenchTab,
  onOpenDashboard,
  onOpenDiagnostics,
  onOpenSettings,
  onOpenAddProject,
  onToggleSidebar,
  onToggleAppRail,
  onOpenLicenses,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    inputRef.current?.focus();
  }, [open, mode]);

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) {
      map.set(p.id, p.name);
    }
    return map;
  }, [projects]);

  const allItems = useMemo<PaletteItem[]>(() => {
    const wsItems: PaletteItem[] = workspaces.map((ws) => ({
      id: `ws:${ws.id}`,
      group: "Workspaces",
      label: ws.name,
      subtitle: `${projectNameById.get(ws.projectId) ?? "Project"}${ws.branch ? ` / ${ws.branch}` : ""}${ws.id === selectedWorkspaceId ? " (active)" : ""}`,
      icon: ws.kind === "worktree" ? GitBranch : FolderGit2,
      run: () => {
        onSelectWorkspace(ws.id);
        onClose();
      },
    }));

    if (mode === "workspaces") {
      return wsItems;
    }

    const navItems: PaletteItem[] = [
      {
        id: "nav:dashboard",
        group: "Navigation",
        label: "Open Agent Dashboard",
        subtitle: "4-bucket Kanban for runs, gates, chats, and bots",
        icon: LayoutGrid,
        run: () => {
          onOpenDashboard();
          onClose();
        },
      },
      {
        id: "nav:chat",
        group: "Navigation",
        label: "Switch to Agent Chat",
        subtitle: "Multi-agent chat, checkpoints, and artifacts",
        icon: MessageSquare,
        run: () => {
          onSelectWorkbenchTab("chat");
          onClose();
        },
      },
      {
        id: "nav:terminal",
        group: "Navigation",
        label: "Switch to Terminal",
        subtitle: "Native PTY sessions and listening ports",
        icon: Terminal,
        run: () => {
          onSelectWorkbenchTab("terminal");
          onClose();
        },
      },
      {
        id: "nav:editor",
        group: "Navigation",
        label: "Switch to Code & Diff",
        subtitle: "Workspace files, staged changes, and git diff",
        icon: Code2,
        run: () => {
          onSelectWorkbenchTab("editor");
          onClose();
        },
      },
      {
        id: "nav:diagnostics",
        group: "Navigation",
        label: "Open Core Diagnostics",
        subtitle: "JSON-RPC ping, binary channel echo, and subsystems",
        icon: Activity,
        run: () => {
          onOpenDiagnostics();
          onClose();
        },
      },
    ];

    const settingsItems: PaletteItem[] = [
      {
        id: "settings:general",
        group: "Settings",
        label: "Open Settings",
        subtitle: "Agents, Vault, Rules, MCP, Remote, Appearance",
        shortcut: "Ctrl+,",
        icon: Settings,
        run: () => {
          onOpenSettings("agents");
          onClose();
        },
      },
      {
        id: "settings:vault",
        group: "Settings",
        label: "Settings: Security & Vault",
        subtitle: "CLI Vault profiles, Sealed Secrets, API Keys, OS Shield",
        icon: Shield,
        run: () => {
          onOpenSettings("vault");
          onClose();
        },
      },
      {
        id: "settings:doctor",
        group: "Settings",
        label: "Settings: Environment Doctor",
        subtitle: "Run health probes and export redacted diagnostic bundle",
        icon: Stethoscope,
        run: () => {
          onOpenSettings("doctor");
          onClose();
        },
      },
      {
        id: "settings:bots",
        group: "Settings",
        label: "Settings: Bots & Automations",
        subtitle: "Inspect bot homes, groups, and scheduled lanes",
        icon: Bot,
        run: () => {
          onOpenSettings("bots");
          onClose();
        },
      },
    ];

    const actionItems: PaletteItem[] = [
      {
        id: "action:add-project",
        group: "Actions",
        label: "Add Local Project",
        subtitle: "Register a Git repository or folder",
        icon: Plus,
        run: () => {
          onClose();
          onOpenAddProject();
        },
      },
      {
        id: "action:toggle-sidebar",
        group: "Actions",
        label: sidebarOpen ? "Hide Projects Sidebar" : "Show Projects Sidebar",
        shortcut: "Ctrl+B",
        icon: PanelLeft,
        run: () => {
          onToggleSidebar();
          onClose();
        },
      },
      {
        id: "action:toggle-rail",
        group: "Actions",
        label: appRailVisible ? "Hide Left App Rail" : "Show Left App Rail",
        icon: PanelLeft,
        run: () => {
          onToggleAppRail();
          onClose();
        },
      },
      {
        id: "action:licenses",
        group: "Actions",
        label: "View Open Source Licenses",
        subtitle: "Third-party attributions (THIRD_PARTY_LICENSES.md)",
        icon: Scale,
        run: () => {
          onClose();
          onOpenLicenses();
        },
      },
    ];

    return [...wsItems, ...navItems, ...settingsItems, ...actionItems];
  }, [
    workspaces,
    projectNameById,
    selectedWorkspaceId,
    mode,
    sidebarOpen,
    appRailVisible,
    onSelectWorkspace,
    onSelectWorkbenchTab,
    onOpenDashboard,
    onOpenDiagnostics,
    onOpenSettings,
    onOpenAddProject,
    onToggleSidebar,
    onToggleAppRail,
    onOpenLicenses,
    onClose,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allItems;
    return allItems.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        (item.subtitle?.toLowerCase().includes(q) ?? false) ||
        item.group.toLowerCase().includes(q)
    );
  }, [allItems, query]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  const safeIndex = filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : 0;
  const activeOptionId = filtered[safeIndex] ? `harpia-cmd-opt-${safeIndex}` : undefined;

  useEffect(() => {
    if (!open) return;
    optionRefs.current[safeIndex]?.scrollIntoView({ block: "nearest" });
  }, [open, safeIndex]);

  if (!open) return null;

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex((prev) => (prev + 1) % filtered.length);
      }
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filtered.length > 0) {
        setActiveIndex((prev) => (prev - 1 + filtered.length) % filtered.length);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const target = filtered[safeIndex];
      if (target) {
        target.run();
      }
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-start justify-center bg-black/65 px-4 pt-[12vh]"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={mode === "workspaces" ? "Quick Open Workspace" : "Command Palette"}
        onKeyDown={handleKeyDown}
        className="w-full max-w-xl overflow-hidden rounded-xl border border-harpia-border bg-harpia-surface shadow-2xl"
      >
        <div className="flex items-center gap-2.5 border-b border-harpia-border px-3.5 py-2.5">
          <Search className="h-4 w-4 shrink-0 text-harpia-muted" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="harpia-cmd-listbox"
            aria-activedescendant={activeOptionId}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              mode === "workspaces"
                ? "Switch workspace or worktree..."
                : "Type a command, workspace, or settings pane..."
            }
            aria-label="Search commands and workspaces"
            className="w-full bg-transparent text-sm text-harpia-text placeholder:text-harpia-muted focus:outline-none"
          />
          <button
            type="button"
            aria-label="Close command palette"
            onClick={onClose}
            className="rounded p-1 text-harpia-muted hover:bg-harpia-elevated hover:text-harpia-text"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        <div
          id="harpia-cmd-listbox"
          role="listbox"
          aria-label="Command results"
          className="max-h-[54vh] overflow-y-auto p-1.5"
        >
          {filtered.length === 0 ? (
            <div className="px-3 py-8 text-center text-xs text-harpia-muted">
              No matching commands or workspaces for &quot;{query}&quot;.
            </div>
          ) : (
            filtered.map((item, idx) => {
              const Icon = item.icon;
              const isSelected = idx === safeIndex;
              return (
                <button
                  key={item.id}
                  id={`harpia-cmd-opt-${idx}`}
                  ref={(el) => {
                    optionRefs.current[idx] = el;
                  }}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={isSelected}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => item.run()}
                  className={`flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left ${
                    isSelected
                      ? "bg-harpia-accent/15 text-harpia-text ring-1 ring-harpia-accent/40"
                      : "text-harpia-text hover:bg-harpia-elevated"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Icon
                      className={`h-4 w-4 shrink-0 ${
                        isSelected ? "text-harpia-accent" : "text-harpia-muted"
                      }`}
                    />
                    <div className="min-w-0">
                      <div className="truncate text-xs font-medium">{item.label}</div>
                      {item.subtitle ? (
                        <div className="truncate text-[11px] text-harpia-muted">
                          {item.subtitle}
                        </div>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="rounded bg-harpia-bg px-1.5 py-0.5 text-[10px] text-harpia-muted">
                      {item.group}
                    </span>
                    {item.shortcut ? (
                      <kbd className="rounded border border-harpia-border bg-harpia-bg px-1.5 py-0.5 font-mono text-[10px] text-harpia-muted">
                        {item.shortcut}
                      </kbd>
                    ) : null}
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between border-t border-harpia-border bg-harpia-bg/60 px-3.5 py-1.5 text-[11px] text-harpia-muted">
          <span>Arrows to navigate, Enter to run, Esc to close</span>
          <span className="harpia-tabular">{filtered.length} items</span>
        </div>
      </div>
    </div>
  );
}
