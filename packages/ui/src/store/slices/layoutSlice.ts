import { create } from "zustand";
import type { HarpiaTransport, UiStateGetResult, UiStateSaveResult } from "@harpia/protocol";

export type RightSidebarTab =
  | "files"
  | "source-control"
  | "checks"
  | "ports"
  | "memory"
  | "sessions";

export type SidebarMode = "workspaces" | "agents";
export type SidebarGroupBy = "repo" | "status" | "none";
export type SidebarSortBy = "smart" | "name" | "recent";

export interface PersistedLayoutState {
  sidebarOpen: boolean;
  sidebarWidth: number;
  rightSidebarOpen: boolean;
  rightSidebarWidth: number;
  rightSidebarTab: RightSidebarTab;
  rightSidebarActivityPosition: "top" | "side";
  appRailVisible: boolean;
  appRailAutoHide: boolean;
  sidebarMode: SidebarMode;
  sidebarGroupBy: SidebarGroupBy;
  sidebarSortBy: SidebarSortBy;
  showSleepingWorkspaces: boolean;
  showActiveOnly: boolean;
}

export const DEFAULT_LAYOUT_STATE: PersistedLayoutState = {
  sidebarOpen: true,
  sidebarWidth: 268,
  rightSidebarOpen: false,
  rightSidebarWidth: 320,
  rightSidebarTab: "files",
  rightSidebarActivityPosition: "top",
  appRailVisible: true,
  appRailAutoHide: false,
  sidebarMode: "workspaces",
  sidebarGroupBy: "repo",
  sidebarSortBy: "smart",
  showSleepingWorkspaces: true,
  showActiveOnly: false,
};

const LAYOUT_STORAGE_KEY = "harpia.shell.layout.v1";

function loadCachedLayout(): PersistedLayoutState {
  if (typeof window === "undefined") return { ...DEFAULT_LAYOUT_STATE };
  try {
    const raw = window.localStorage.getItem(LAYOUT_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_LAYOUT_STATE };
    return {
      ...DEFAULT_LAYOUT_STATE,
      ...(JSON.parse(raw) as Partial<PersistedLayoutState>),
    };
  } catch {
    return { ...DEFAULT_LAYOUT_STATE };
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;

export interface LayoutStoreState extends PersistedLayoutState {
  revision: number;
  hydrated: boolean;
  hydrateLayout: (transport: HarpiaTransport) => Promise<void>;
  patchLayout: (patch: Partial<PersistedLayoutState>, transport?: HarpiaTransport | null) => void;
  toggleRightSidebar: (transport?: HarpiaTransport | null) => void;
  setRightSidebarTab: (tab: RightSidebarTab, transport?: HarpiaTransport | null) => void;
}

function extractPersisted(state: PersistedLayoutState): PersistedLayoutState {
  return {
    sidebarOpen: state.sidebarOpen,
    sidebarWidth: Math.max(210, Math.min(420, Math.round(state.sidebarWidth))),
    rightSidebarOpen: state.rightSidebarOpen,
    rightSidebarWidth: Math.max(240, Math.min(540, Math.round(state.rightSidebarWidth))),
    rightSidebarTab: state.rightSidebarTab,
    rightSidebarActivityPosition: state.rightSidebarActivityPosition,
    appRailVisible: state.appRailVisible,
    appRailAutoHide: state.appRailAutoHide,
    sidebarMode: state.sidebarMode,
    sidebarGroupBy: state.sidebarGroupBy,
    sidebarSortBy: state.sidebarSortBy,
    showSleepingWorkspaces: state.showSleepingWorkspaces,
    showActiveOnly: state.showActiveOnly,
  };
}

export const useLayoutStore = create<LayoutStoreState>((set, get) => ({
  ...loadCachedLayout(),
  revision: 0,
  hydrated: false,

  hydrateLayout: async (transport) => {
    try {
      const res = await transport.call<UiStateGetResult>("uiState.get", {
        key: "shell.layout",
      });
      if (res.value && typeof res.value === "object") {
        const merged = extractPersisted({
          ...DEFAULT_LAYOUT_STATE,
          ...(res.value as Partial<PersistedLayoutState>),
        });
        if (typeof window !== "undefined") {
          try {
            window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(merged));
          } catch {
            // Ignore
          }
        }
        set({ ...merged, revision: res.revision, hydrated: true });
        return;
      }
      set({ revision: res.revision, hydrated: true });
    } catch {
      set({ hydrated: true });
    }
  },

  patchLayout: (patch, transport) => {
    const next = extractPersisted({ ...get(), ...patch });
    set(next);
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore
      }
    }
    if (!transport) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const currentRev = get().revision;
      const snapshot = extractPersisted(get());
      void transport
        .call<UiStateSaveResult>("uiState.save", {
          key: "shell.layout",
          value: snapshot,
          expectedRevision: currentRev > 0 ? currentRev : null,
        })
        .then((saved) => set({ revision: saved.revision }))
        .catch(() => {
          // Retry once without CAS if another window updated layout
          void transport
            .call<UiStateSaveResult>("uiState.save", {
              key: "shell.layout",
              value: snapshot,
              expectedRevision: null,
            })
            .then((saved) => set({ revision: saved.revision }))
            .catch(() => {});
        });
    }, 220);
  },

  toggleRightSidebar: (transport) => {
    get().patchLayout({ rightSidebarOpen: !get().rightSidebarOpen }, transport);
  },

  setRightSidebarTab: (rightSidebarTab, transport) => {
    get().patchLayout({ rightSidebarTab, rightSidebarOpen: true }, transport);
  },
}));
