import { create } from "zustand";
import { loadPersistedLocale, persistLocale, type HarpiaLocale } from "../i18n";
import type {
  AddProjectParams,
  CreateWorkspaceParams,
  GitStatusSummary,
  HarpiaTransport,
  PingResult,
  ProjectRecord,
  SystemInfo,
  WorkspaceRecord,
  WorkspaceSpaceReport,
} from "@harpia/protocol";

export interface PingMeasurement {
  result: PingResult;
  latencyMs: number;
}

export interface BinaryEchoMeasurement {
  channelId: number;
  sentText: string;
  receivedText: string;
  matched: boolean;
  latencyMs: number;
}

export type ActiveView = "workspace" | "dashboard" | "diagnostics";

export type WorkbenchTab = "chat" | "terminal" | "editor" | "overview";

export type SettingsTabId =
  | "agents"
  | "accounts"
  | "rules"
  | "memory"
  | "mcp"
  | "cli"
  | "vault"
  | "general"
  | "bots"
  | "appearance"
  | "automations"
  | "connectors"
  | "browser"
  | "remote"
  | "plugins"
  | "shortcuts"
  | "doctor"
  | "licenses";

export interface StatusBarVisibility {
  channel: boolean;
  transport: boolean;
  git: boolean;
  terminals: boolean;
  vault: boolean;
  doctor: boolean;
}

interface HarpiaUiState {
  systemInfo: SystemInfo | null;
  projects: ProjectRecord[];
  workspaces: WorkspaceRecord[];
  deletedWorkspaces: WorkspaceRecord[];
  selectedWorkspaceId: string | null;
  workspaceHistory: string[];
  historyIndex: number;
  gitStatusById: Record<string, GitStatusSummary>;
  gitStatusErrorById: Record<string, string>;
  spaceReport: WorkspaceSpaceReport | null;
  activeView: ActiveView;
  activeWorkbenchTab: WorkbenchTab;
  appRailVisible: boolean;
  sidebarOpen: boolean;
  sidebarWidth: number;
  locale: HarpiaLocale;
  commandPaletteOpen: boolean;
  commandPaletteMode: "all" | "workspaces";
  settingsOpen: boolean;
  settingsTab: SettingsTabId;
  statusBarVisibility: StatusBarVisibility;
  lastPing: PingMeasurement | null;
  lastBinaryEcho: BinaryEchoMeasurement | null;
  error: string | null;
  isLoading: boolean;
  isMutating: boolean;
  licensesOpen: boolean;
  clearError: () => void;
  setActiveView: (view: ActiveView) => void;
  setActiveWorkbenchTab: (tab: WorkbenchTab) => void;
  setSelectedWorkspaceId: (id: string | null) => void;
  navigateWorkspaceBack: () => void;
  navigateWorkspaceForward: () => void;
  setAppRailVisible: (visible: boolean) => void;
  setSidebarOpen: (open: boolean) => void;
  setSidebarWidth: (width: number) => void;
  setLocale: (locale: HarpiaLocale) => void;
  openCommandPalette: (mode?: "all" | "workspaces") => void;
  closeCommandPalette: () => void;
  openSettings: (tab?: SettingsTabId) => void;
  closeSettings: () => void;
  setSettingsTab: (tab: SettingsTabId) => void;
  toggleStatusBarWidget: (key: keyof StatusBarVisibility) => void;
  setLicensesOpen: (open: boolean) => void;
  resetForTransport: () => void;
  refreshAll: (transport: HarpiaTransport, preferSelectedId?: string | null) => Promise<void>;
  refreshGitStatus: (transport: HarpiaTransport, workspaceId: string) => Promise<void>;
  refreshSpaceReport: (transport: HarpiaTransport) => Promise<void>;
  addProject: (transport: HarpiaTransport, params: AddProjectParams) => Promise<boolean>;
  removeProject: (transport: HarpiaTransport, id: string) => Promise<void>;
  createWorkspace: (transport: HarpiaTransport, params: CreateWorkspaceParams) => Promise<boolean>;
  togglePin: (transport: HarpiaTransport, ws: WorkspaceRecord) => Promise<void>;
  toggleSleep: (transport: HarpiaTransport, ws: WorkspaceRecord) => Promise<void>;
  archiveWorkspace: (transport: HarpiaTransport, id: string) => Promise<void>;
  restoreWorkspace: (transport: HarpiaTransport, id: string) => Promise<void>;
  deleteWorkspacePermanent: (
    transport: HarpiaTransport,
    id: string,
    force?: boolean
  ) => Promise<boolean>;
  runPing: (transport: HarpiaTransport) => Promise<void>;
  runBinaryEcho: (transport: HarpiaTransport) => Promise<void>;
}

let transportEpoch = 0;
let infoSeq = 0;
let pingSeq = 0;
let binarySeq = 0;
let spaceReportSeq = 0;
const gitStatusSeqById = new Map<string, number>();

export const useHarpiaStore = create<HarpiaUiState>((set, get) => ({
  systemInfo: null,
  projects: [],
  workspaces: [],
  deletedWorkspaces: [],
  selectedWorkspaceId: null,
  workspaceHistory: [],
  historyIndex: -1,
  gitStatusById: {},
  gitStatusErrorById: {},
  spaceReport: null,
  activeView: "workspace",
  activeWorkbenchTab: "chat",
  appRailVisible: true,
  sidebarOpen: true,
  sidebarWidth: 272,
  locale: loadPersistedLocale(),
  commandPaletteOpen: false,
  commandPaletteMode: "all",
  settingsOpen: false,
  settingsTab: "agents",
  statusBarVisibility: {
    channel: true,
    transport: true,
    git: true,
    terminals: true,
    vault: true,
    doctor: true,
  },
  lastPing: null,
  lastBinaryEcho: null,
  error: null,
  isLoading: false,
  isMutating: false,
  licensesOpen: false,

  clearError: () => set({ error: null }),
  setActiveView: (view) => set({ activeView: view }),
  setActiveWorkbenchTab: (tab) => set({ activeWorkbenchTab: tab, activeView: "workspace" }),
  setSelectedWorkspaceId: (id) => {
    const state = get();
    if (!id) {
      set({ selectedWorkspaceId: null, activeView: "workspace" });
      return;
    }
    if (state.selectedWorkspaceId === id) {
      set({ activeView: "workspace" });
      return;
    }
    const truncated = state.workspaceHistory.slice(0, state.historyIndex + 1);
    const nextHistory =
      truncated[truncated.length - 1] === id ? truncated : [...truncated, id].slice(-30);
    set({
      selectedWorkspaceId: id,
      workspaceHistory: nextHistory,
      historyIndex: nextHistory.length - 1,
      activeView: "workspace",
    });
  },
  navigateWorkspaceBack: () => {
    const { workspaceHistory, historyIndex, workspaces } = get();
    if (historyIndex <= 0) return;
    const activeIds = new Set(workspaces.map((w) => w.id));
    for (let idx = historyIndex - 1; idx >= 0; idx -= 1) {
      const targetId = workspaceHistory[idx];
      if (targetId && activeIds.has(targetId)) {
        set({ selectedWorkspaceId: targetId, historyIndex: idx, activeView: "workspace" });
        return;
      }
    }
  },
  navigateWorkspaceForward: () => {
    const { workspaceHistory, historyIndex, workspaces } = get();
    if (historyIndex < 0 || historyIndex >= workspaceHistory.length - 1) return;
    const activeIds = new Set(workspaces.map((w) => w.id));
    for (let idx = historyIndex + 1; idx < workspaceHistory.length; idx += 1) {
      const targetId = workspaceHistory[idx];
      if (targetId && activeIds.has(targetId)) {
        set({ selectedWorkspaceId: targetId, historyIndex: idx, activeView: "workspace" });
        return;
      }
    }
  },
  setAppRailVisible: (visible) => set({ appRailVisible: visible }),
  setSidebarOpen: (open) => set({ sidebarOpen: open }),
  setSidebarWidth: (width) => set({ sidebarWidth: Math.max(210, Math.min(420, Math.round(width))) }),
  setLocale: (locale) => {
    persistLocale(locale);
    set({ locale });
  },
  openCommandPalette: (mode = "all") =>
    set({ commandPaletteOpen: true, commandPaletteMode: mode }),
  closeCommandPalette: () => set({ commandPaletteOpen: false }),
  openSettings: (tab) =>
    set((state) => ({
      settingsOpen: true,
      settingsTab: tab ?? state.settingsTab,
    })),
  closeSettings: () => set({ settingsOpen: false }),
  setSettingsTab: (tab) => set({ settingsTab: tab }),
  toggleStatusBarWidget: (key) =>
    set((state) => ({
      statusBarVisibility: {
        ...state.statusBarVisibility,
        [key]: !state.statusBarVisibility[key],
      },
    })),
  setLicensesOpen: (open) => set({ licensesOpen: open }),

  resetForTransport: () => {
    transportEpoch += 1;
    infoSeq += 1;
    pingSeq += 1;
    binarySeq += 1;
    spaceReportSeq += 1;
    gitStatusSeqById.clear();
    set({
      systemInfo: null,
      projects: [],
      workspaces: [],
      deletedWorkspaces: [],
      selectedWorkspaceId: null,
      workspaceHistory: [],
      historyIndex: -1,
      gitStatusById: {},
      gitStatusErrorById: {},
      spaceReport: null,
      lastPing: null,
      lastBinaryEcho: null,
      error: null,
      isLoading: false,
      isMutating: false,
    });
  },

  refreshAll: async (transport, preferSelectedId) => {
    const epoch = transportEpoch;
    const seq = ++infoSeq;
    set({ isLoading: true, error: null });
    try {
      const [info, projects, workspaces, deletedWorkspaces] = await Promise.all([
        transport.systemInfo(),
        transport.call<ProjectRecord[]>("project.list", null),
        transport.call<WorkspaceRecord[]>("workspace.list", null),
        transport.call<WorkspaceRecord[]>("workspace.listDeleted", null),
      ]);
      if (epoch !== transportEpoch || seq !== infoSeq) return;

      const activeIds = new Set(workspaces.map((w) => w.id));
      const prunedGit: Record<string, GitStatusSummary> = {};
      const prunedErr: Record<string, string> = {};
      for (const [id, st] of Object.entries(get().gitStatusById)) {
        if (activeIds.has(id)) prunedGit[id] = st;
      }
      for (const [id, msg] of Object.entries(get().gitStatusErrorById)) {
        if (activeIds.has(id)) prunedErr[id] = msg;
      }

      const candidate = preferSelectedId ?? get().selectedWorkspaceId;
      const validSelected =
        candidate && activeIds.has(candidate) ? candidate : (workspaces[0]?.id ?? null);
      const rawHistory = get().workspaceHistory.filter((id) => activeIds.has(id));
      const dedupHistory: string[] = [];
      for (const id of rawHistory) {
        if (dedupHistory[dedupHistory.length - 1] !== id) {
          dedupHistory.push(id);
        }
      }
      let nextHistory = dedupHistory;
      let nextHistoryIndex = Math.min(get().historyIndex, nextHistory.length - 1);
      if (validSelected) {
        if (nextHistory[nextHistoryIndex] !== validSelected) {
          const existingIdx = nextHistory.indexOf(validSelected);
          if (preferSelectedId || existingIdx === -1) {
            nextHistory = [...nextHistory.slice(0, Math.max(0, nextHistoryIndex + 1)), validSelected].slice(-30);
            nextHistoryIndex = nextHistory.length - 1;
          } else {
            nextHistoryIndex = existingIdx;
          }
        }
      } else {
        nextHistory = [];
        nextHistoryIndex = -1;
      }
      set({
        systemInfo: info,
        projects,
        workspaces,
        deletedWorkspaces,
        selectedWorkspaceId: validSelected,
        workspaceHistory: nextHistory,
        historyIndex: nextHistoryIndex,
        gitStatusById: prunedGit,
        gitStatusErrorById: prunedErr,
        spaceReport: null,
        isLoading: false,
      });
    } catch (err) {
      if (epoch !== transportEpoch || seq !== infoSeq) return;
      set({
        error: err instanceof Error ? err.message : String(err),
        isLoading: false,
      });
    }
  },

  refreshGitStatus: async (transport, workspaceId) => {
    const epoch = transportEpoch;
    const ws = get().workspaces.find((w) => w.id === workspaceId);
    if (!ws || ws.kind !== "worktree") return;
    const seq = (gitStatusSeqById.get(workspaceId) ?? 0) + 1;
    gitStatusSeqById.set(workspaceId, seq);
    try {
      const status = await transport.call<GitStatusSummary>("workspace.gitStatus", {
        id: workspaceId,
      });
      if (epoch !== transportEpoch || gitStatusSeqById.get(workspaceId) !== seq) return;
      set((state) => {
        const nextErr = { ...state.gitStatusErrorById };
        delete nextErr[workspaceId];
        return {
          gitStatusById: { ...state.gitStatusById, [workspaceId]: status },
          gitStatusErrorById: nextErr,
        };
      });
    } catch (err) {
      if (epoch !== transportEpoch || gitStatusSeqById.get(workspaceId) !== seq) return;
      set((state) => ({
        gitStatusErrorById: {
          ...state.gitStatusErrorById,
          [workspaceId]: err instanceof Error ? err.message : String(err),
        },
      }));
    }
  },

  refreshSpaceReport: async (transport) => {
    const epoch = transportEpoch;
    const seq = ++spaceReportSeq;
    try {
      const report = await transport.call<WorkspaceSpaceReport>("workspace.spaceAnalysis", null);
      if (epoch !== transportEpoch || seq !== spaceReportSeq) return;
      set({ spaceReport: report, error: null });
    } catch (err) {
      if (epoch !== transportEpoch || seq !== spaceReportSeq) return;
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  addProject: async (transport, params) => {
    if (get().isMutating) return false;
    const epoch = transportEpoch;
    set({ isMutating: true, error: null });
    try {
      await transport.call<ProjectRecord>("project.add", params);
      if (epoch !== transportEpoch) return false;
      await get().refreshAll(transport);
      return true;
    } catch (err) {
      if (epoch === transportEpoch) {
        set({ error: err instanceof Error ? err.message : String(err) });
      }
      return false;
    } finally {
      if (epoch === transportEpoch) set({ isMutating: false });
    }
  },

  removeProject: async (transport, id) => {
    if (get().isMutating) return;
    const epoch = transportEpoch;
    set({ isMutating: true, error: null });
    try {
      await transport.call<boolean>("project.remove", { id });
      if (epoch !== transportEpoch) return;
      await get().refreshAll(transport);
    } catch (err) {
      if (epoch === transportEpoch) {
        set({ error: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      if (epoch === transportEpoch) set({ isMutating: false });
    }
  },

  createWorkspace: async (transport, params) => {
    if (get().isMutating) return false;
    const epoch = transportEpoch;
    set({ isMutating: true, error: null });
    try {
      const created = await transport.call<WorkspaceRecord>("workspace.create", params);
      if (epoch !== transportEpoch) return false;
      set({ activeView: "workspace" });
      await get().refreshAll(transport, created.id);
      return true;
    } catch (err) {
      if (epoch === transportEpoch) {
        set({ error: err instanceof Error ? err.message : String(err) });
      }
      return false;
    } finally {
      if (epoch === transportEpoch) set({ isMutating: false });
    }
  },

  togglePin: async (transport, ws) => {
    if (get().isMutating) return;
    const epoch = transportEpoch;
    set({ isMutating: true, error: null });
    try {
      await transport.call<WorkspaceRecord>("workspace.update", {
        id: ws.id,
        isPinned: !ws.isPinned,
      });
      if (epoch !== transportEpoch) return;
      await get().refreshAll(transport, ws.id);
    } catch (err) {
      if (epoch === transportEpoch) {
        set({ error: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      if (epoch === transportEpoch) set({ isMutating: false });
    }
  },

  toggleSleep: async (transport, ws) => {
    if (get().isMutating) return;
    const epoch = transportEpoch;
    set({ isMutating: true, error: null });
    try {
      await transport.call<WorkspaceRecord>("workspace.sleep", {
        id: ws.id,
        sleeping: !ws.isSleeping,
      });
      if (epoch !== transportEpoch) return;
      await get().refreshAll(transport, ws.id);
    } catch (err) {
      if (epoch === transportEpoch) {
        set({ error: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      if (epoch === transportEpoch) set({ isMutating: false });
    }
  },

  archiveWorkspace: async (transport, id) => {
    if (get().isMutating) return;
    const epoch = transportEpoch;
    set({ isMutating: true, error: null });
    try {
      await transport.call<WorkspaceRecord>("workspace.archive", { id });
      if (epoch !== transportEpoch) return;
      await get().refreshAll(transport);
    } catch (err) {
      if (epoch === transportEpoch) {
        set({ error: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      if (epoch === transportEpoch) set({ isMutating: false });
    }
  },

  restoreWorkspace: async (transport, id) => {
    if (get().isMutating) return;
    const epoch = transportEpoch;
    set({ isMutating: true, error: null });
    try {
      await transport.call<WorkspaceRecord>("workspace.restore", { id });
      if (epoch !== transportEpoch) return;
      set({ activeView: "workspace" });
      await get().refreshAll(transport, id);
    } catch (err) {
      if (epoch === transportEpoch) {
        set({ error: err instanceof Error ? err.message : String(err) });
      }
    } finally {
      if (epoch === transportEpoch) set({ isMutating: false });
    }
  },

  deleteWorkspacePermanent: async (transport, id, force = false) => {
    if (get().isMutating) return false;
    const epoch = transportEpoch;
    set({ isMutating: true, error: null });
    try {
      await transport.call<boolean>("workspace.deletePermanent", { id, force });
      if (epoch !== transportEpoch) return false;
      await get().refreshAll(transport);
      return true;
    } catch (err) {
      if (epoch === transportEpoch) {
        set({ error: err instanceof Error ? err.message : String(err) });
      }
      return false;
    } finally {
      if (epoch === transportEpoch) set({ isMutating: false });
    }
  },

  runPing: async (transport) => {
    const epoch = transportEpoch;
    const seq = ++pingSeq;
    try {
      const start = performance.now();
      const result = await transport.ping({ message: `ping-from-${transport.kind}` });
      if (epoch !== transportEpoch || seq !== pingSeq) return;
      const latencyMs = Math.round((performance.now() - start) * 100) / 100;
      set({ lastPing: { result, latencyMs }, error: null });
    } catch (err) {
      if (epoch !== transportEpoch || seq !== pingSeq) return;
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },

  runBinaryEcho: async (transport) => {
    const epoch = transportEpoch;
    const seq = ++binarySeq;
    try {
      const channelId = 7;
      const sentText = `harpia-mux-${Date.now()}-${seq}`;
      const payload = new TextEncoder().encode(sentText);
      const start = performance.now();
      const echoed = await transport.echoBinaryFrame(channelId, payload);
      if (epoch !== transportEpoch || seq !== binarySeq) return;
      const latencyMs = Math.round((performance.now() - start) * 100) / 100;
      const receivedText = new TextDecoder().decode(echoed.payload);
      set({
        lastBinaryEcho: {
          channelId: echoed.channelId,
          sentText,
          receivedText,
          matched: echoed.channelId === channelId && receivedText === sentText,
          latencyMs,
        },
        error: null,
      });
    } catch (err) {
      if (epoch !== transportEpoch || seq !== binarySeq) return;
      set({ error: err instanceof Error ? err.message : String(err) });
    }
  },
}));
