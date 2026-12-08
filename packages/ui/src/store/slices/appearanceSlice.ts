import { create } from "zustand";
import type { HarpiaTransport, SettingsMapResult } from "@harpia/protocol";
import {
  DEFAULT_APPEARANCE,
  applyDocumentTheme,
  type AppearancePreferences,
  type ThemeLook,
  type ThemeMode,
} from "../../appearance/themeEngine";

const STORAGE_KEY = "harpia.appearance.v1";

function loadCachedAppearance(): AppearancePreferences {
  if (typeof window === "undefined") return { ...DEFAULT_APPEARANCE };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_APPEARANCE };
    const parsed = JSON.parse(raw) as Partial<AppearancePreferences>;
    return {
      themeMode: parsed.themeMode ?? DEFAULT_APPEARANCE.themeMode,
      themeLook: parsed.themeLook ?? DEFAULT_APPEARANCE.themeLook,
      reduceEffects: Boolean(parsed.reduceEffects),
      zoomPercent:
        typeof parsed.zoomPercent === "number"
          ? Math.max(75, Math.min(150, parsed.zoomPercent))
          : DEFAULT_APPEARANCE.zoomPercent,
      uiFontScale:
        typeof parsed.uiFontScale === "number"
          ? Math.max(0.85, Math.min(1.25, parsed.uiFontScale))
          : DEFAULT_APPEARANCE.uiFontScale,
      sidebarTint: Boolean(parsed.sidebarTint),
    };
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

function cacheAppearance(prefs: AppearancePreferences): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore quota errors
  }
}

export interface AppearanceStoreState {
  preferences: AppearancePreferences;
  effectiveTheme: "dark" | "light";
  hydrated: boolean;
  hydrateFromTransport: (transport: HarpiaTransport) => Promise<void>;
  setThemeMode: (mode: ThemeMode, transport?: HarpiaTransport | null) => void;
  setThemeLook: (look: ThemeLook, transport?: HarpiaTransport | null) => void;
  setReduceEffects: (reduce: boolean, transport?: HarpiaTransport | null) => void;
  setZoomPercent: (zoom: number, transport?: HarpiaTransport | null) => void;
  stepZoom: (delta: number, transport?: HarpiaTransport | null) => void;
  setSidebarTint: (tint: boolean, transport?: HarpiaTransport | null) => void;
  updatePreferences: (
    patch: Partial<AppearancePreferences>,
    transport?: HarpiaTransport | null
  ) => void;
}

const initialPrefs = loadCachedAppearance();

export const useAppearanceStore = create<AppearanceStoreState>((set, get) => ({
  preferences: initialPrefs,
  effectiveTheme: applyDocumentTheme(initialPrefs),
  hydrated: false,

  hydrateFromTransport: async (transport) => {
    try {
      const res = await transport.call<SettingsMapResult>("settings.get", {
        keys: ["appearance"],
      });
      const remote = res.entries?.appearance as Partial<AppearancePreferences> | undefined;
      if (remote && typeof remote === "object") {
        const merged: AppearancePreferences = {
          ...get().preferences,
          ...remote,
        };
        cacheAppearance(merged);
        const effective = applyDocumentTheme(merged);
        set({ preferences: merged, effectiveTheme: effective, hydrated: true });
        return;
      }
      set({ hydrated: true });
    } catch {
      set({ hydrated: true });
    }
  },

  updatePreferences: (patch, transport) => {
    const next: AppearancePreferences = {
      ...get().preferences,
      ...patch,
    };
    next.zoomPercent = Math.max(75, Math.min(150, Math.round(next.zoomPercent)));
    cacheAppearance(next);
    const effective = applyDocumentTheme(next);
    set({ preferences: next, effectiveTheme: effective });
    if (transport) {
      void transport.call("settings.set", { key: "appearance", value: next }).catch(() => {});
    }
  },

  setThemeMode: (themeMode, transport) => get().updatePreferences({ themeMode }, transport),
  setThemeLook: (themeLook, transport) => get().updatePreferences({ themeLook }, transport),
  setReduceEffects: (reduceEffects, transport) =>
    get().updatePreferences({ reduceEffects }, transport),
  setZoomPercent: (zoomPercent, transport) => get().updatePreferences({ zoomPercent }, transport),
  stepZoom: (delta, transport) => {
    const current = get().preferences.zoomPercent;
    get().updatePreferences({ zoomPercent: current + delta }, transport);
  },
  setSidebarTint: (sidebarTint, transport) => get().updatePreferences({ sidebarTint }, transport),
}));
