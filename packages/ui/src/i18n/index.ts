export type HarpiaLocale = "en" | "pt-BR";

const DICTIONARIES = {
  en: {
    "nav.workspaces": "Workspaces",
    "nav.dashboard": "Agent Dashboard",
    "nav.diagnostics": "Core Diagnostics",
    "nav.settings": "Settings",
    "nav.licenses": "Open Source Licenses",
    "sidebar.addProject": "Project",
    "sidebar.noProjects": "No projects yet",
    "sidebar.recentlyDeleted": "Recently Deleted",
    "tabs.chat": "Chat",
    "tabs.terminal": "Terminal",
    "tabs.editor": "Code & Diff",
    "tabs.overview": "Overview",
    "actions.search": "Search",
    "actions.refresh": "Refresh",
    "settings.language": "Interface Language",
  },
  "pt-BR": {
    "nav.workspaces": "Workspaces",
    "nav.dashboard": "Painel de Agentes",
    "nav.diagnostics": "Diagnósticos",
    "nav.settings": "Configurações",
    "nav.licenses": "Licenças Open Source",
    "sidebar.addProject": "Projeto",
    "sidebar.noProjects": "Nenhum projeto ainda",
    "sidebar.recentlyDeleted": "Excluídos Recentemente",
    "tabs.chat": "Chat",
    "tabs.terminal": "Terminal",
    "tabs.editor": "Código & Diff",
    "tabs.overview": "Visão Geral",
    "actions.search": "Buscar",
    "actions.refresh": "Atualizar",
    "settings.language": "Idioma da Interface",
  },
} as const;

export type I18nKey = keyof typeof DICTIONARIES.en;

export function translate(locale: HarpiaLocale, key: I18nKey): string {
  const dict = DICTIONARIES[locale];
  return (dict ? dict[key] : undefined) ?? DICTIONARIES.en[key];
}

export function loadPersistedLocale(): HarpiaLocale {
  try {
    const saved = window.localStorage.getItem("harpia.locale");
    if (saved === "en" || saved === "pt-BR") return saved;
  } catch {
    // ignore storage errors
  }
  return "en";
}

export function persistLocale(locale: HarpiaLocale): void {
  try {
    window.localStorage.setItem("harpia.locale", locale);
    document.documentElement.lang = locale;
  } catch {
    // ignore storage errors
  }
}
