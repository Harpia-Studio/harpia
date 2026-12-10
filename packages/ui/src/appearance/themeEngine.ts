export type ThemeMode = "dark" | "light" | "system";
export type ThemeLook = "harpia-charcoal" | "midnight-slate" | "obsidian-mono" | "daylight-paper";

export interface AppearancePreferences {
  themeMode: ThemeMode;
  themeLook: ThemeLook;
  reduceEffects: boolean;
  zoomPercent: number;
  uiFontScale: number;
  sidebarTint: boolean;
}

export const DEFAULT_APPEARANCE: AppearancePreferences = {
  themeMode: "dark",
  themeLook: "harpia-charcoal",
  reduceEffects: false,
  zoomPercent: 100,
  uiFontScale: 1,
  sidebarTint: false,
};

export function resolveEffectiveTheme(mode: ThemeMode): "dark" | "light" {
  if (mode === "dark" || mode === "light") return mode;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  }
  return "dark";
}

export function applyDocumentTheme(prefs: AppearancePreferences): "dark" | "light" {
  const effective = resolveEffectiveTheme(prefs.themeMode);
  if (typeof document === "undefined") return effective;

  const root = document.documentElement;
  root.setAttribute("data-theme", effective);
  root.setAttribute("data-look", prefs.themeLook);
  root.setAttribute("data-reduce-effects", prefs.reduceEffects ? "true" : "false");
  root.setAttribute("data-sidebar-tint", prefs.sidebarTint ? "true" : "false");
  root.style.colorScheme = effective;

  const clampedZoom = Math.max(75, Math.min(200, Math.round(prefs.zoomPercent)));
  root.style.setProperty("--harpia-zoom-scale", String(clampedZoom / 100));
  root.style.fontSize = `${Math.round(16 * (clampedZoom / 100) * prefs.uiFontScale)}px`;
  return effective;
}

export function watchSystemTheme(onChange: (effective: "dark" | "light") => void): () => void {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return () => {};
  }
  const mq = window.matchMedia("(prefers-color-scheme: light)");
  const listener = (ev: MediaQueryListEvent) => {
    onChange(ev.matches ? "light" : "dark");
  };
  mq.addEventListener("change", listener);
  return () => mq.removeEventListener("change", listener);
}
