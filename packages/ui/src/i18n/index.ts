import { useEffect, useState } from "react";

export type LocaleCode = "en" | "pt-BR" | "es";
export type HarpiaLocale = LocaleCode;
export type LocalePreference = LocaleCode | "system";
export type I18nKey = string;

const LOCALE_STORAGE_KEY = "harpia.locale";

const CATALOGS: Record<LocaleCode, Record<string, string>> = {
  en: {
    "nav.workspaces": "Workspaces",
    "nav.dashboard": "Agent Dashboard",
    "nav.tasks": "Tasks",
    "nav.automations": "Automations",
    "nav.artifacts": "Artifacts",
    "nav.skills": "Skills",
    "nav.memory": "AI Memory",
    "nav.plugins": "Plugins",
    "nav.mobile": "Mobile",
    "nav.diagnostics": "Diagnostics",
    "nav.settings": "Settings",
    "nav.licenses": "Open Source Licenses",
    "sidebar.projects": "Projects & Workspaces",
    "sidebar.bots": "Bots",
    "sidebar.addProject": "Add Project",
    "sidebar.newWorktree": "New Worktree",
    "sidebar.recentlyDeleted": "Recently Deleted",
    "sidebar.modeWorkspaces": "Workspaces",
    "sidebar.modeAgents": "Agents",
    "sidebar.searchPlaceholder": "Filter workspaces...",
    "rightSidebar.files": "Files",
    "rightSidebar.sourceControl": "Source Control",
    "rightSidebar.checks": "Checks",
    "rightSidebar.ports": "Ports",
    "rightSidebar.memory": "AI Memory",
    "rightSidebar.sessions": "Sessions",
    "tabs.chat": "Native Chat",
    "tabs.terminal": "Terminal",
    "tabs.editor": "Code & Diff",
    "tabs.browser": "Browser",
    "tabs.emulator": "Emulator",
    "tabs.overview": "Overview",
    "tabs.splitRight": "Split Right",
    "tabs.splitDown": "Split Down",
    "tabs.close": "Close Tab",
    "tabs.pin": "Pin Tab",
    "tabs.unpin": "Unpin Tab",
    "palette.placeholder": "Jump to workspace, bot, task, or command...",
    "palette.quickOpenPlaceholder": "Quick open file by name...",
    "status.doctorOk": "Doctor OK",
    "status.doctorWarn": "Doctor Warn",
    "status.doctorError": "Doctor Error",
    "status.doctorChecking": "Checking...",
    "status.vault": "Vault",
    "status.terminals": "Terminals",
    "settings.title": "Settings",
    "settings.searchPlaceholder": "Search settings...",
    "settings.appearance": "Appearance",
    "settings.theme": "Theme",
    "settings.themeDark": "Dark",
    "settings.themeLight": "Light",
    "settings.themeSystem": "System",
    "settings.look": "Visual Look",
    "settings.language": "Language",
    "settings.zoom": "Interface Zoom",
    "settings.reduceEffects": "Reduce visual effects",
    "common.cancel": "Cancel",
    "common.confirm": "Confirm",
    "common.save": "Save",
    "common.delete": "Delete",
    "common.refresh": "Refresh",
    "common.create": "Create",
    "common.close": "Close",
    "common.loading": "Loading...",
    "common.empty": "Nothing here yet.",
    "workspace.count": "{{count}} workspaces",
  },
  "pt-BR": {
    "nav.workspaces": "Workspaces",
    "nav.dashboard": "Painel de Agentes",
    "nav.tasks": "Tarefas",
    "nav.automations": "Automacoes",
    "nav.artifacts": "Artefatos",
    "nav.skills": "Skills",
    "nav.memory": "Memoria IA",
    "nav.plugins": "Plugins",
    "nav.mobile": "Mobile",
    "nav.diagnostics": "Diagnosticos",
    "nav.settings": "Configuracoes",
    "nav.licenses": "Licencas Open Source",
    "sidebar.projects": "Projetos e Workspaces",
    "sidebar.bots": "Bots",
    "sidebar.addProject": "Adicionar Projeto",
    "sidebar.newWorktree": "Novo Worktree",
    "sidebar.recentlyDeleted": "Excluidos Recentemente",
    "sidebar.modeWorkspaces": "Workspaces",
    "sidebar.modeAgents": "Agentes",
    "sidebar.searchPlaceholder": "Filtrar workspaces...",
    "rightSidebar.files": "Arquivos",
    "rightSidebar.sourceControl": "Controle de Versao",
    "rightSidebar.checks": "Verificacoes",
    "rightSidebar.ports": "Portas",
    "rightSidebar.memory": "Memoria IA",
    "rightSidebar.sessions": "Sessoes",
    "tabs.chat": "Chat Nativo",
    "tabs.terminal": "Terminal",
    "tabs.editor": "Codigo e Diff",
    "tabs.browser": "Navegador",
    "tabs.emulator": "Emulador",
    "tabs.overview": "Visao Geral",
    "tabs.splitRight": "Dividir a Direita",
    "tabs.splitDown": "Dividir Abaixo",
    "tabs.close": "Fechar Aba",
    "tabs.pin": "Fixar Aba",
    "tabs.unpin": "Desafixar Aba",
    "palette.placeholder": "Ir para workspace, bot, tarefa ou comando...",
    "palette.quickOpenPlaceholder": "Abrir arquivo por nome...",
    "status.doctorOk": "Doctor OK",
    "status.doctorWarn": "Doctor Alerta",
    "status.doctorError": "Doctor Erro",
    "status.doctorChecking": "Verificando...",
    "status.vault": "Cofre",
    "status.terminals": "Terminais",
    "settings.title": "Configuracoes",
    "settings.searchPlaceholder": "Buscar configuracoes...",
    "settings.appearance": "Aparencia",
    "settings.theme": "Tema",
    "settings.themeDark": "Escuro",
    "settings.themeLight": "Claro",
    "settings.themeSystem": "Sistema",
    "settings.look": "Estilo Visual",
    "settings.language": "Idioma",
    "settings.zoom": "Zoom da Interface",
    "settings.reduceEffects": "Reduzir efeitos visuais",
    "common.cancel": "Cancelar",
    "common.confirm": "Confirmar",
    "common.save": "Salvar",
    "common.delete": "Excluir",
    "common.refresh": "Atualizar",
    "common.create": "Criar",
    "common.close": "Fechar",
    "common.loading": "Carregando...",
    "common.empty": "Nada por aqui ainda.",
    "workspace.count": "{{count}} workspaces",
  },
  es: {
    "nav.workspaces": "Espacios",
    "nav.dashboard": "Panel de Agentes",
    "nav.tasks": "Tareas",
    "nav.automations": "Automatizaciones",
    "nav.artifacts": "Artefactos",
    "nav.skills": "Skills",
    "nav.memory": "Memoria IA",
    "nav.plugins": "Plugins",
    "nav.mobile": "Movil",
    "nav.diagnostics": "Diagnosticos",
    "nav.settings": "Configuracion",
    "nav.licenses": "Licencias Open Source",
    "sidebar.projects": "Proyectos y Espacios",
    "sidebar.bots": "Bots",
    "sidebar.addProject": "Agregar Proyecto",
    "sidebar.newWorktree": "Nuevo Worktree",
    "sidebar.recentlyDeleted": "Eliminados Recientemente",
    "sidebar.modeWorkspaces": "Espacios",
    "sidebar.modeAgents": "Agentes",
    "sidebar.searchPlaceholder": "Filtrar espacios...",
    "rightSidebar.files": "Archivos",
    "rightSidebar.sourceControl": "Control de Versiones",
    "rightSidebar.checks": "Comprobaciones",
    "rightSidebar.ports": "Puertos",
    "rightSidebar.memory": "Memoria IA",
    "rightSidebar.sessions": "Sesiones",
    "tabs.chat": "Chat Nativo",
    "tabs.terminal": "Terminal",
    "tabs.editor": "Codigo y Diff",
    "tabs.browser": "Navegador",
    "tabs.emulator": "Emulador",
    "tabs.overview": "Resumen",
    "tabs.splitRight": "Dividir a la Derecha",
    "tabs.splitDown": "Dividir Abajo",
    "tabs.close": "Cerrar Pestana",
    "tabs.pin": "Fijar Pestana",
    "tabs.unpin": "Desfijar Pestana",
    "palette.placeholder": "Ir a espacio, bot, tarea o comando...",
    "palette.quickOpenPlaceholder": "Abrir archivo por nombre...",
    "status.doctorOk": "Doctor OK",
    "status.doctorWarn": "Doctor Aviso",
    "status.doctorError": "Doctor Error",
    "status.doctorChecking": "Comprobando...",
    "status.vault": "Boveda",
    "status.terminals": "Terminales",
    "settings.title": "Configuracion",
    "settings.searchPlaceholder": "Buscar configuraciones...",
    "settings.appearance": "Apariencia",
    "settings.theme": "Tema",
    "settings.themeDark": "Oscuro",
    "settings.themeLight": "Claro",
    "settings.themeSystem": "Sistema",
    "settings.look": "Estilo Visual",
    "settings.language": "Idioma",
    "settings.zoom": "Zoom de Interfaz",
    "settings.reduceEffects": "Reducir efectos visuales",
    "common.cancel": "Cancelar",
    "common.confirm": "Confirmar",
    "common.save": "Guardar",
    "common.delete": "Eliminar",
    "common.refresh": "Actualizar",
    "common.create": "Crear",
    "common.close": "Cerrar",
    "common.loading": "Cargando...",
    "common.empty": "Nada por aqui aun.",
    "workspace.count": "{{count}} espacios",
  },
};

function detectSystemLocale(): LocaleCode {
  if (typeof navigator === "undefined") return "en";
  const lang = (navigator.language || "en").toLowerCase();
  if (lang.startsWith("pt")) return "pt-BR";
  if (lang.startsWith("es")) return "es";
  return "en";
}

function readStoredLocale(): LocaleCode {
  if (typeof window === "undefined") return "en";
  try {
    const raw = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (raw === "pt-BR" || raw === "en" || raw === "es") return raw;
    if (raw === "system") return detectSystemLocale();
  } catch {
    // Ignore
  }
  return "en";
}

let activeLocale: LocaleCode = readStoredLocale();
const localeListeners = new Set<(locale: LocaleCode) => void>();

export function getLocale(): LocaleCode {
  return activeLocale;
}

export function setLocale(pref: LocalePreference): LocaleCode {
  const resolved: LocaleCode = pref === "system" ? detectSystemLocale() : pref;
  activeLocale = resolved;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, pref);
    } catch {
      // Ignore
    }
  }
  for (const listener of localeListeners) {
    listener(resolved);
  }
  return resolved;
}

export function t(
  key: string,
  vars?: Record<string, string | number>,
  locale: LocaleCode = activeLocale
): string {
  let text = CATALOGS[locale]?.[key] ?? CATALOGS.en[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{{${k}}}`, String(v));
    }
  }
  return text;
}

export function loadPersistedLocale(): HarpiaLocale {
  return readStoredLocale();
}

export function persistLocale(locale: HarpiaLocale): void {
  setLocale(locale);
}

export function translate(locale: HarpiaLocale, key: I18nKey, vars?: Record<string, string | number>): string {
  return t(key, vars, locale);
}

export function useTranslation() {
  const [locale, setLocalState] = useState<LocaleCode>(activeLocale);

  useEffect(() => {
    const listener = (next: LocaleCode) => setLocalState(next);
    localeListeners.add(listener);
    return () => {
      localeListeners.delete(listener);
    };
  }, []);

  return {
    locale,
    setLocale,
    t: (key: string, vars?: Record<string, string | number>) => t(key, vars, locale),
  };
}
