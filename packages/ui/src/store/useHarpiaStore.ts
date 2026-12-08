import { create } from "zustand";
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

export type ActiveView = "workspace" | "diagnostics";

interface HarpiaUiState {
  systemInfo: SystemInfo | null;
  projects: ProjectRecord[];
  workspaces: WorkspaceRecord[];
  deletedWorkspaces: WorkspaceRecord[];
  selectedWorkspaceId: string | null;
  gitStatusById: Record<string, GitStatusSummary>;
  gitStatusErrorById: Record<string, string>;
  spaceReport: WorkspaceSpaceReport | null;
  activeView: ActiveView;
  lastPing: PingMeasurement | null;
  lastBinaryEcho: BinaryEchoMeasurement | null;
  error: string | null;
  isLoading: boolean;
  isMutating: boolean;
  licensesOpen: boolean;
  clearError: () => void;
  setActiveView: (view: ActiveView) => void;
  setSelectedWorkspaceId: (id: string | null) => void;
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
const gitStatusSeqById = new Map<string, number>();

export const useHarpiaStore = create<HarpiaUiState>((set, get) => ({
  systemInfo: null,
  projects: [],
  workspaces: [],
  deletedWorkspaces: [],
  selectedWorkspaceId: null,
  gitStatusById: {},
  gitStatusErrorById: {},
  spaceReport: null,
  activeView: "workspace",
  lastPing: null,
  lastBinaryEcho: null,
  error: null,
  isLoading: false,
  isMutating: false,
  licensesOpen: false,

  clearError: () => set({ error: null }),
  setActiveView: (view) => set({ activeView: view }),
  setSelectedWorkspaceId: (id) => set({ selectedWorkspaceId: id, activeView: "workspace" }),
  setLicensesOpen: (open) => set({ licensesOpen: open }),

  resetForTransport: () => {
    transportEpoch += 1;
    infoSeq += 1;
    pingSeq += 1;
    binarySeq += 1;
    gitStatusSeqById.clear();
    set({
      systemInfo: null,
      projects: [],
      workspaces: [],
      deletedWorkspaces: [],
      selectedWorkspaceId: null,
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
      set({
        systemInfo: info,
        projects,
        workspaces,
        deletedWorkspaces,
        selectedWorkspaceId: validSelected,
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
    try {
      const report = await transport.call<WorkspaceSpaceReport>("workspace.spaceAnalysis", null);
      if (epoch !== transportEpoch) return;
      set({ spaceReport: report, error: null });
    } catch (err) {
      if (epoch !== transportEpoch) return;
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
