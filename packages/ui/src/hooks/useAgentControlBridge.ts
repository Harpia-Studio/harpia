import { useCallback, useEffect, useState } from "react";
import type {
  ApprovalRequestRecord,
  ApprovalResolveParams,
  ApprovalResolveResult,
  HarpiaTransport,
  UiCommandAckParams,
  UiCommandAction,
  UiCommandEvent,
  UiSnapshot,
} from "@harpia/protocol";
import {
  useHarpiaStore,
  type ActiveView,
  type SettingsTabId,
  type StatusBarVisibility,
  type WorkbenchTab,
} from "../store/useHarpiaStore";

const VALID_VIEWS = new Set<ActiveView>(["workspace", "dashboard", "diagnostics"]);
const VALID_TABS = new Set<WorkbenchTab>(["chat", "terminal", "editor", "overview"]);
const VALID_SETTINGS_TABS = new Set<SettingsTabId>([
  "agents",
  "accounts",
  "rules",
  "memory",
  "mcp",
  "cli",
  "vault",
  "general",
  "bots",
  "appearance",
  "automations",
  "connectors",
  "browser",
  "remote",
  "plugins",
  "shortcuts",
  "doctor",
  "licenses",
]);
const VALID_STATUS_BAR_KEYS = new Set<keyof StatusBarVisibility>([
  "channel",
  "transport",
  "git",
  "terminals",
  "vault",
  "doctor",
]);

export interface AgentNotificationBanner {
  id: string;
  title: string;
  message: string;
  level: string;
}

export interface AgentControlBridgeState {
  pendingApprovals: ApprovalRequestRecord[];
  activeApproval: ApprovalRequestRecord | null;
  lastNotification: AgentNotificationBanner | null;
  dismissNotification: () => void;
  resolveApproval: (params: ApprovalResolveParams) => Promise<ApprovalResolveResult>;
}

function executeUiAction(
  action: UiCommandAction,
  onNotify: (banner: AgentNotificationBanner) => void
): { ok: boolean; error?: string } {
  const store = useHarpiaStore.getState();
  switch (action.kind) {
    case "setActiveView": {
      if (!VALID_VIEWS.has(action.view as ActiveView)) {
        return { ok: false, error: `invalid view '${action.view}'` };
      }
      store.setActiveView(action.view as ActiveView);
      return { ok: true };
    }
    case "setWorkbenchTab": {
      if (!VALID_TABS.has(action.tab as WorkbenchTab)) {
        return { ok: false, error: `invalid workbench tab '${action.tab}'` };
      }
      store.setActiveWorkbenchTab(action.tab as WorkbenchTab);
      return { ok: true };
    }
    case "selectWorkspace": {
      store.setSelectedWorkspaceId(action.workspaceId ?? null);
      return { ok: true };
    }
    case "navigateBack": {
      store.navigateWorkspaceBack();
      return { ok: true };
    }
    case "navigateForward": {
      store.navigateWorkspaceForward();
      return { ok: true };
    }
    case "setSidebar": {
      if (typeof action.open === "boolean") {
        store.setSidebarOpen(action.open);
      }
      if (typeof action.width === "number" && Number.isFinite(action.width)) {
        store.setSidebarWidth(action.width);
      }
      return { ok: true };
    }
    case "setAppRail": {
      store.setAppRailVisible(Boolean(action.visible));
      return { ok: true };
    }
    case "openSettings": {
      const tab = action.tab;
      if (tab && !VALID_SETTINGS_TABS.has(tab as SettingsTabId)) {
        return { ok: false, error: `invalid settings tab '${tab}'` };
      }
      store.openSettings(tab ? (tab as SettingsTabId) : undefined);
      return { ok: true };
    }
    case "closeSettings": {
      store.closeSettings();
      return { ok: true };
    }
    case "openCommandPalette": {
      const mode = action.mode === "workspaces" ? "workspaces" : "all";
      store.openCommandPalette(mode);
      return { ok: true };
    }
    case "closeCommandPalette": {
      store.closeCommandPalette();
      return { ok: true };
    }
    case "setLocale": {
      if (action.locale !== "en" && action.locale !== "pt-BR") {
        return { ok: false, error: `unsupported locale '${action.locale}'` };
      }
      store.setLocale(action.locale);
      return { ok: true };
    }
    case "toggleStatusBarWidget": {
      if (!VALID_STATUS_BAR_KEYS.has(action.key as keyof StatusBarVisibility)) {
        return { ok: false, error: `invalid status bar widget '${action.key}'` };
      }
      store.toggleStatusBarWidget(action.key as keyof StatusBarVisibility);
      return { ok: true };
    }
    case "notify": {
      onNotify({
        id: `notif-${Date.now()}`,
        title: action.title,
        message: action.message,
        level: action.level ?? "info",
      });
      return { ok: true };
    }
    default:
      return { ok: false, error: "unsupported UI command action" };
  }
}

/**
 * Bridges the Rust `AgentControlEngine` with the live React/Zustand Harpia UI:
 * - Executes typed `ui.command` push events and sends `ui.command.ack`
 * - Reports live UI snapshots via `ui.state.report`
 * - Subscribes to `approval.requested` / `approval.resolved` to drive the 2FA Approval Modal
 */
export function useAgentControlBridge(transport: HarpiaTransport): AgentControlBridgeState {
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequestRecord[]>([]);
  const [lastNotification, setLastNotification] = useState<AgentNotificationBanner | null>(null);

  const activeView = useHarpiaStore((s) => s.activeView);
  const activeWorkbenchTab = useHarpiaStore((s) => s.activeWorkbenchTab);
  const selectedWorkspaceId = useHarpiaStore((s) => s.selectedWorkspaceId);
  const appRailVisible = useHarpiaStore((s) => s.appRailVisible);
  const sidebarOpen = useHarpiaStore((s) => s.sidebarOpen);
  const sidebarWidth = useHarpiaStore((s) => s.sidebarWidth);
  const settingsOpen = useHarpiaStore((s) => s.settingsOpen);
  const settingsTab = useHarpiaStore((s) => s.settingsTab);
  const commandPaletteOpen = useHarpiaStore((s) => s.commandPaletteOpen);
  const locale = useHarpiaStore((s) => s.locale);

  const approvalModalOpen = pendingApprovals.length > 0;

  // Hydrate any pending approvals on mount / transport switch.
  useEffect(() => {
    let cancelled = false;
    transport
      .call<ApprovalRequestRecord[]>("control.approval.list", { pendingOnly: true })
      .then((items) => {
        if (!cancelled && Array.isArray(items)) {
          setPendingApprovals(items.filter((item) => item.status === "pending"));
        }
      })
      .catch(() => {
        // Non-fatal in minimal test transports.
      });
    return () => {
      cancelled = true;
    };
  }, [transport]);

  // Subscribe to backend push events (`ui.command`, `approval.requested`, `approval.resolved`).
  useEffect(() => {
    if (!transport.subscribe) return;

    const unsubUi = transport.subscribe("ui.command", (evt) => {
      const payload = evt.payload as UiCommandEvent | null;
      if (!payload || typeof payload.commandId !== "string" || !payload.action) return;
      const result = executeUiAction(payload.action, setLastNotification);
      const ack: UiCommandAckParams = {
        commandId: payload.commandId,
        ok: result.ok,
        error: result.error ?? null,
      };
      void transport.call("ui.command.ack", ack).catch(() => {
        // Best-effort ack.
      });
    });

    const unsubApprovalReq = transport.subscribe("approval.requested", (evt) => {
      const rec = evt.payload as ApprovalRequestRecord | null;
      if (!rec || typeof rec.id !== "string") return;
      setPendingApprovals((prev) => {
        if (prev.some((p) => p.id === rec.id)) return prev;
        return [rec, ...prev];
      });
    });

    const unsubApprovalRes = transport.subscribe("approval.resolved", (evt) => {
      const rec = evt.payload as ApprovalRequestRecord | null;
      if (!rec || typeof rec.id !== "string") return;
      setPendingApprovals((prev) => prev.filter((p) => p.id !== rec.id));
    });

    return () => {
      unsubUi();
      unsubApprovalReq();
      unsubApprovalRes();
    };
  }, [transport]);

  // Report live UI snapshot whenever key shell state changes.
  useEffect(() => {
    const snapshot: UiSnapshot = {
      activeView,
      activeWorkbenchTab,
      selectedWorkspaceId,
      appRailVisible,
      sidebarOpen,
      sidebarWidth,
      settingsOpen,
      settingsTab,
      commandPaletteOpen,
      locale,
      approvalModalOpen,
      updatedAtMs: Date.now(),
    };
    const timer = window.setTimeout(() => {
      void transport.call("ui.state.report", snapshot).catch(() => {
        // Best-effort snapshot report.
      });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [
    transport,
    activeView,
    activeWorkbenchTab,
    selectedWorkspaceId,
    appRailVisible,
    sidebarOpen,
    sidebarWidth,
    settingsOpen,
    settingsTab,
    commandPaletteOpen,
    locale,
    approvalModalOpen,
  ]);

  const resolveApproval = useCallback(
    async (params: ApprovalResolveParams): Promise<ApprovalResolveResult> => {
      const res = await transport.call<ApprovalResolveResult>("control.approval.resolve", params);
      setPendingApprovals((prev) => prev.filter((p) => p.id !== params.requestId));
      return res;
    },
    [transport]
  );

  const dismissNotification = useCallback(() => {
    setLastNotification(null);
  }, []);

  return {
    pendingApprovals,
    activeApproval: pendingApprovals[0] ?? null,
    lastNotification,
    dismissNotification,
    resolveApproval,
  };
}
