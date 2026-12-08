export { HarpiaApp, type HarpiaAppProps } from "./HarpiaApp";
export { useHarpiaStore } from "./store/useHarpiaStore";
export { useAppearanceStore } from "./store/slices/appearanceSlice";
export { useLayoutStore, type RightSidebarTab, type SidebarMode } from "./store/slices/layoutSlice";
export {
  useTabsStore,
  type WorkspaceTabKind,
  type WorkspaceTabItem,
  type TabLayoutNode,
  type TabGroupNode,
  type TabSplitNode,
} from "./store/slices/tabsSlice";
export { createHarpiaApi, type HarpiaApi } from "./api/harpiaApi";
export {
  applyDocumentTheme,
  resolveEffectiveTheme,
  watchSystemTheme,
  type ThemeMode,
  type ThemeLook,
  type AppearancePreferences,
} from "./appearance/themeEngine";
export { ErrorBoundary } from "./components/ErrorBoundary";
export { AgentDashboard } from "./components/AgentDashboard";
export { CommentMarkdown } from "./components/markdown/CommentMarkdown";
export { BrowserPane, EmulatorPane } from "./components/panes/BrowserAndEmulatorPanes";
export * from "./components/pages/RailPages";
export * from "./components/ui";
export * from "./components/shell";
export {
  t,
  translate,
  getLocale,
  setLocale,
  useTranslation,
  type LocaleCode,
  type LocalePreference,
  type HarpiaLocale,
  type I18nKey,
} from "./i18n";
