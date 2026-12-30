import { enabledEnvironmentIds } from "@harpia/client-runtime/state/connections";
import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "@harpia/client-runtime/state/models";
import { isShownUnderParent } from "@harpia/client-runtime/state/threads";
import type { EnvironmentId, OrchestrationV2ThreadShell, ThreadId } from "@harpia/contracts";
import * as Notifications from "expo-notifications";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react-native";
import { AppState, Platform } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { m } from "../../i18n/messages";
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";
import {
  cancelAllAndroidLocalAlerts,
  cancelAndroidLocalAlert,
  isAndroidLocalMonitorRunning,
  postAndroidLocalAlert,
  subscribeAndroidMonitorPaused,
  subscribeAndroidMonitorRunningChanged,
  supportsAndroidBackgroundMonitor,
  supportsAndroidLocalNotifications,
  updateAndroidLocalMonitor,
} from "./androidNotifications";
import {
  buildAndroidLocalMonitorPayload,
  buildLocalNotificationObservation,
  createLocalThreadNotificationGate,
  encodeLocalThreadPath,
  isSnoozedForLocalNotification,
  shouldDeliverLocalAlertKind,
  type LocalMonitorThreadSummary,
  type LocalThreadAlertKind,
  type LocalThreadNotificationObservation,
} from "./localThreadNotifications.logic";
import { requestAgentNotificationPermission } from "./notificationPermissions";
import {
  agentAwarenessNotificationsReady,
  subscribeAgentAwarenessRegistrationStatus,
} from "./remoteRegistration";

interface WatchedThreadState {
  readonly raw: OrchestrationV2ThreadShell;
  readonly subagentRequest: PendingSubagentRequest | null;
  readonly thread: EnvironmentThreadShell;
  readonly projectName: string;
  readonly observation: LocalThreadNotificationObservation;
}

interface WatchedEnvironment {
  unsubscribe: () => void;
  previous: Map<ThreadId, WatchedThreadState>;
  reconnecting: boolean;
  readonly gate: ReturnType<typeof createLocalThreadNotificationGate<ThreadId>>;
}

let osPermissionGranted = false;
let currentPathOnScreen: string | null = null;
let localAlertSeq = 0;
const activeExpoAlertIds = new Map<string, string>();
const monitorStatusListeners = new Set<() => void>();
let syncMonitorNow: (() => void) | null = null;

function notifyMonitorStatusListeners(): void {
  for (const listener of monitorStatusListeners) {
    listener();
  }
}

export function subscribeLocalMonitorStatus(listener: () => void): () => void {
  monitorStatusListeners.add(listener);
  return () => {
    monitorStatusListeners.delete(listener);
  };
}

export function getLocalMonitorRunningSnapshot(): boolean {
  return Platform.OS === "android" && isAndroidLocalMonitorRunning();
}

export async function refreshLocalNotificationsPermission(): Promise<boolean> {
  if (Platform.OS !== "ios" && Platform.OS !== "android") {
    osPermissionGranted = false;
    return false;
  }
  try {
    const permissions = await Notifications.getPermissionsAsync();
    osPermissionGranted = permissions.granted;
  } catch {
    osPermissionGranted = false;
  }
  syncMonitorNow?.();
  notifyMonitorStatusListeners();
  return osPermissionGranted;
}

function alertKeyFor(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `${environmentId}:${threadId}`;
}

function alertKeyFromThreadPath(path: string | null): string | null {
  if (!path) return null;
  const match = /^\/threads\/([^/]+)\/([^/]+)(?:\/|$)/.exec(path);
  if (!match?.[1] || !match[2]) return null;
  try {
    return `${decodeURIComponent(match[1])}:${decodeURIComponent(match[2])}`;
  } catch {
    return null;
  }
}

function cancelLocalAlert(alertKey: string): void {
  if (Platform.OS === "android" && supportsAndroidLocalNotifications()) {
    cancelAndroidLocalAlert(alertKey);
  }
  const trackedId = activeExpoAlertIds.get(alertKey);
  if (trackedId !== undefined) {
    activeExpoAlertIds.delete(alertKey);
    void Notifications.dismissNotificationAsync(trackedId).catch(() => undefined);
  }
}

function cancelAllLocalAlerts(): void {
  if (Platform.OS === "android" && supportsAndroidLocalNotifications()) {
    cancelAllAndroidLocalAlerts();
  }
  if (activeExpoAlertIds.size > 0) {
    const ids = [...activeExpoAlertIds.values()];
    activeExpoAlertIds.clear();
    for (const id of ids) {
      void Notifications.dismissNotificationAsync(id).catch(() => undefined);
    }
  }
}

/** Called when the active route changes so an opened thread's alert clears automatically. */
export function notifyLocalNotificationsActivePath(path: string | null): void {
  currentPathOnScreen = path;
  const alertKey = alertKeyFromThreadPath(path);
  if (alertKey !== null) {
    cancelLocalAlert(alertKey);
  }
}

function readLocalPreferences(): {
  readonly localEnabled: boolean;
  readonly onlyWhenNeeded: boolean;
  readonly backgroundMonitorEnabled: boolean;
} | null {
  const result = appAtomRegistry.get(mobilePreferencesAtom);
  if (!AsyncResult.isSuccess(result)) {
    return null;
  }
  return {
    localEnabled: result.value.localNotificationsEnabled !== false,
    onlyWhenNeeded: result.value.notificationsOnlyWhenNeeded === true,
    backgroundMonitorEnabled: result.value.backgroundMonitorEnabled !== false,
  };
}

function isEnvironmentCoveredByCloudPush(environmentId: EnvironmentId): boolean {
  if (!agentAwarenessNotificationsReady()) return false;
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .agentActivityPublishing === true
  );
}

function formatLocalAlertCopy(
  kind: LocalThreadAlertKind,
  thread: EnvironmentThreadShell,
  projectName: string,
): { readonly title: string; readonly body: string; readonly actionLabel: string } {
  const threadTitle = thread.title.trim() || m(msg("Untitled thread"));
  const detail = projectName ? `${threadTitle} · ${projectName}` : threadTitle;
  const errorText = thread.runtime?.lastError?.trim();
  switch (kind) {
    case "approval":
      return {
        title: m(msg("Approval needed")),
        body: detail,
        actionLabel: m(msg({ context: "notification action button" })`Approve`),
      };
    case "input":
      return {
        title: m(msg("Question for you")),
        body: detail,
        actionLabel: m(msg({ context: "notification action button" })`Answer`),
      };
    case "request":
      return {
        title: m(msg("Guest request")),
        body: detail,
        actionLabel: m(msg({ context: "notification action button" })`Open`),
      };
    case "failed":
      return {
        title: m(msg("Thread failed")),
        body: errorText ? `${detail}\n${errorText}` : detail,
        actionLabel: m(msg({ context: "notification action button" })`Open`),
      };
    case "limited":
      return {
        title: m(msg("Usage limit reached")),
        body: errorText ? `${detail}\n${errorText}` : detail,
        actionLabel: m(msg({ context: "notification action button" })`Open`),
      };
    case "completion":
      return {
        title: m(msg("Finished")),
        body: detail,
        actionLabel: m(msg({ context: "notification action button" })`Open`),
      };
  }
}

async function deliverLocalNotification(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly kind: LocalThreadAlertKind;
  readonly thread: EnvironmentThreadShell;
  readonly projectName: string;
}): Promise<void> {
  const path = encodeLocalThreadPath(String(input.environmentId), String(input.threadId));
  if (AppState.currentState === "active" && currentPathOnScreen === path) {
    return;
  }
  const { title, body, actionLabel } = formatLocalAlertCopy(
    input.kind,
    input.thread,
    input.projectName,
  );
  const alertKey = alertKeyFor(input.environmentId, input.threadId);
  if (Platform.OS === "android" && supportsAndroidLocalNotifications()) {
    postAndroidLocalAlert({
      alertKey,
      title,
      body,
      path,
      actionLabel,
    });
    return;
  }
  const nextId = `harpia-local:${alertKey}:${++localAlertSeq}`;
  const previousId = activeExpoAlertIds.get(alertKey);
  activeExpoAlertIds.set(alertKey, nextId);
  try {
    if (previousId !== undefined) {
      await Notifications.dismissNotificationAsync(previousId).catch(() => undefined);
    }
    if (activeExpoAlertIds.get(alertKey) !== nextId) {
      return;
    }
    await Notifications.scheduleNotificationAsync({
      identifier: nextId,
      content: {
        title,
        body,
        sound: true,
        data: {
          environmentId: String(input.environmentId),
          threadId: String(input.threadId),
          deepLink: path,
        },
      },
      trigger: null,
    });
    if (activeExpoAlertIds.get(alertKey) !== nextId) {
      await Notifications.dismissNotificationAsync(nextId).catch(() => undefined);
    }
  } catch {
    if (activeExpoAlertIds.get(alertKey) === nextId) {
      activeExpoAlertIds.delete(alertKey);
    }
    // Ignore local scheduling failures when OS permission was revoked mid-flight.
  }
}

/** Sends a real high-priority test notification so the user can verify alerts immediately. */
export async function sendLocalTestNotification(): Promise<
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: "denied"; readonly canAskAgain: boolean }
  | { readonly ok: false; readonly reason: "error"; readonly detail: string }
> {
  const permissionExit = await runtime.runPromiseExit(requestAgentNotificationPermission);
  if (permissionExit._tag === "Failure") {
    return { ok: false, reason: "error", detail: m(msg("Could not request notification access.")) };
  }
  const permission = permissionExit.value;
  if (permission.type !== "granted") {
    osPermissionGranted = false;
    notifyMonitorStatusListeners();
    return {
      ok: false,
      reason: "denied",
      canAskAgain: permission.type === "denied" ? permission.canAskAgain : false,
    };
  }
  osPermissionGranted = true;
  syncMonitorNow?.();
  notifyMonitorStatusListeners();

  const title = m(msg("Harpia notifications are working"));
  const body = m(
    msg("You will be alerted here when an agent needs approval, asks a question, or finishes."),
  );

  if (Platform.OS === "android" && supportsAndroidLocalNotifications()) {
    const posted = postAndroidLocalAlert({
      alertKey: "test",
      title,
      body,
      path: "/",
      actionLabel: m(msg({ context: "notification action button" })`Open`),
      bypassOnScreenCheck: true,
    });
    return posted
      ? { ok: true }
      : {
          ok: false,
          reason: "error",
          detail: m(msg("The Agent alerts channel is muted in Android notification settings.")),
        };
  }

  try {
    await Notifications.scheduleNotificationAsync({
      content: {
        title,
        body,
        sound: true,
        data: { deepLink: "/" },
      },
      trigger: null,
    });
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: "error",
      detail: error instanceof Error ? error.message : m(msg("Could not post test notification.")),
    };
  }
}

/**
 * Watches live thread shells across all connected environments and delivers local OS
 * notifications + maintains Android's remoteMessaging foreground monitor without needing
 * Harpia Connect or Firebase.
 */
export function installLocalThreadNotifications(): () => void {
  const watched = new Map<EnvironmentId, WatchedEnvironment>();
  const deliveredVisitedAtMs = new Map<string, number>();

  const visitedAtMs = (thread: EnvironmentThreadShell) =>
    thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : Number.NEGATIVE_INFINITY;

  const syncAndroidMonitor = () => {
    if (Platform.OS !== "android" || !supportsAndroidBackgroundMonitor()) return;
    const prefs = readLocalPreferences();
    if (prefs === null) return;
    const uncoveredEnvironments: Array<[EnvironmentId, WatchedEnvironment]> = [];
    for (const entry of watched) {
      if (!isEnvironmentCoveredByCloudPush(entry[0])) {
        uncoveredEnvironments.push(entry);
      }
    }
    const shouldRun =
      osPermissionGranted &&
      prefs.localEnabled &&
      prefs.backgroundMonitorEnabled &&
      uncoveredEnvironments.length > 0;

    if (!shouldRun) {
      updateAndroidLocalMonitor(false, {});
      notifyMonitorStatusListeners();
      return;
    }

    const summaries: LocalMonitorThreadSummary[] = [];
    for (const [environmentId, entry] of uncoveredEnvironments) {
      if (entry.reconnecting) continue;
      for (const state of entry.previous.values()) {
        if (state.thread.archivedAt !== null) continue;
        if (
          isSnoozedForLocalNotification(state.thread, state.observation.completedAt, Date.now())
        ) {
          continue;
        }
        const status = state.observation.status;
        if (status === "failed" || status === "limited") {
          if (state.thread.settledOverride === "settled") continue;
          const failureAtMs = state.observation.completedAt ?? Date.parse(state.thread.updatedAt);
          if (Number.isFinite(failureAtMs) && visitedAtMs(state.thread) >= failureAtMs) {
            continue;
          }
        }
        const updatedAtMs = Date.parse(state.thread.updatedAt);
        summaries.push({
          environmentId: String(environmentId),
          threadId: String(state.thread.id),
          title: state.thread.title,
          projectName: state.projectName,
          status,
          updatedAtMs: Number.isFinite(updatedAtMs) ? updatedAtMs : 0,
        });
      }
    }

    const payload = buildAndroidLocalMonitorPayload(summaries, uncoveredEnvironments.length);
    updateAndroidLocalMonitor(true, payload);
    notifyMonitorStatusListeners();
  };

  syncMonitorNow = syncAndroidMonitor;

  const present = (
    environmentId: EnvironmentId,
    state: WatchedThreadState,
    kind: LocalThreadAlertKind,
  ) => {
    if (!osPermissionGranted) return;
    const prefs = readLocalPreferences();
    if (prefs === null || !prefs.localEnabled) return;
    // Skip local alert only when this environment is covered by cloud FCM/APNs push.
    if (isEnvironmentCoveredByCloudPush(environmentId)) return;
    if (!shouldDeliverLocalAlertKind(kind, prefs.onlyWhenNeeded)) return;

    const key = alertKeyFor(environmentId, state.thread.id);
    deliveredVisitedAtMs.set(key, visitedAtMs(state.thread));
    void deliverLocalNotification({
      environmentId,
      threadId: state.thread.id,
      kind,
      thread: state.thread,
      projectName: state.projectName,
    });
  };

  const observeEnvironment = (
    environmentId: EnvironmentId,
    entry: WatchedEnvironment,
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
    projectTitleById: ReadonlyMap<string, string>,
  ) => {
    const previous = entry.previous;
    const next = new Map<ThreadId, WatchedThreadState>();
    const subagentRequests = appAtomRegistry.get(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
    );
    const delegatedUnderParent = appAtomRegistry.get(
      environmentThreadShells.delegatedUnderParentAtom,
    );
    const changed: Array<[WatchedThreadState | undefined, WatchedThreadState]> = [];

    for (const rawThread of threads) {
      if (
        isShownUnderParent(
          { environmentId, threadId: rawThread.id },
          rawThread.lineage,
          delegatedUnderParent,
        )
      ) {
        continue;
      }
      const prior = previous.get(rawThread.id);
      const subagentRequest = subagentRequests.get(rawThread.id) ?? null;
      const projectName = projectTitleById.get(String(rawThread.projectId)) ?? "";
      if (
        !entry.reconnecting &&
        prior?.raw === rawThread &&
        prior.subagentRequest === subagentRequest &&
        prior.projectName === projectName
      ) {
        next.set(rawThread.id, prior);
        continue;
      }
      const thread = presentThreadShell(environmentId, rawThread, subagentRequest);
      const observation = buildLocalNotificationObservation(rawThread, thread);
      const state: WatchedThreadState = {
        raw: rawThread,
        subagentRequest,
        thread,
        projectName,
        observation,
      };
      next.set(thread.id, state);
      changed.push([prior, state]);

      // Clear active alert if another client (e.g., desktop) visited the thread.
      const key = alertKeyFor(environmentId, thread.id);
      const alertVisitedAt = deliveredVisitedAtMs.get(key);
      if (alertVisitedAt !== undefined && visitedAtMs(thread) > alertVisitedAt) {
        deliveredVisitedAtMs.delete(key);
        cancelLocalAlert(key);
      }
    }

    entry.reconnecting = false;
    entry.previous = next;
    entry.gate.retain(new Set(next.keys()));

    const now = Date.now();
    for (const [prior, state] of changed) {
      entry.gate.observe(state.thread.id, prior?.observation, state.observation, {
        archived: state.thread.archivedAt !== null,
        quiet: state.raw.latestRunStopRequested === true,
        snoozed: isSnoozedForLocalNotification(state.thread, state.observation.completedAt, now),
      });
    }

    syncAndroidMonitor();
  };

  const watchEnvironment = (environmentId: EnvironmentId): WatchedEnvironment => {
    const entry: WatchedEnvironment = {
      previous: new Map(),
      reconnecting: false,
      unsubscribe: () => {},
      gate: createLocalThreadNotificationGate<ThreadId>((threadId, kind) => {
        const state = entry.previous.get(threadId);
        if (state) present(environmentId, state, kind);
      }),
    };

    let currentThreads: ReadonlyArray<OrchestrationV2ThreadShell> | null = null;
    let currentProjects = new Map<string, string>();

    const reobserve = () => {
      if (currentThreads !== null) {
        observeEnvironment(environmentId, entry, currentThreads, currentProjects);
      }
    };

    const unsubscribeShell = appAtomRegistry.subscribe(
      environmentShell.stateValueAtom(environmentId),
      (shell) => {
        if (shell.status === "live" && Option.isSome(shell.snapshot)) {
          currentThreads = shell.snapshot.value.threads;
          currentProjects = new Map(
            shell.snapshot.value.projects.map((project) => [String(project.id), project.title]),
          );
          reobserve();
          return;
        }
        currentThreads = null;
        entry.reconnecting = true;
        syncAndroidMonitor();
      },
      { immediate: true },
    );

    const unsubscribeRequests = appAtomRegistry.subscribe(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
      reobserve,
    );

    const unsubscribeDelegated = appAtomRegistry.subscribe(
      environmentThreadShells.delegatedUnderParentAtom,
      reobserve,
    );

    entry.unsubscribe = () => {
      unsubscribeShell();
      unsubscribeRequests();
      unsubscribeDelegated();
      entry.gate.clear();
    };

    return entry;
  };

  const syncEnvironments = () => {
    const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
    const activeIds = new Set(enabledEnvironmentIds(catalog));
    for (const [environmentId, entry] of watched) {
      if (!activeIds.has(environmentId)) {
        entry.unsubscribe();
        watched.delete(environmentId);
      }
    }
    for (const environmentId of activeIds) {
      if (!watched.has(environmentId)) {
        watched.set(environmentId, watchEnvironment(environmentId));
      }
    }
    syncAndroidMonitor();
  };

  const unsubscribeCatalog = appAtomRegistry.subscribe(
    environmentCatalog.catalogValueAtom,
    syncEnvironments,
    { immediate: true },
  );

  const unsubscribePreferences = appAtomRegistry.subscribe(mobilePreferencesAtom, () => {
    const prefs = readLocalPreferences();
    if (prefs !== null && !prefs.localEnabled) {
      deliveredVisitedAtMs.clear();
      cancelAllLocalAlerts();
    }
    syncAndroidMonitor();
  });

  const unsubscribeCloudRegistration = subscribeAgentAwarenessRegistrationStatus(() => {
    syncAndroidMonitor();
  });

  const unsubscribeServerConfigs = appAtomRegistry.subscribe(environmentServerConfigsAtom, () => {
    syncAndroidMonitor();
  });

  const appStateSub = AppState.addEventListener("change", (nextState) => {
    if (nextState === "active") {
      void refreshLocalNotificationsPermission();
    }
  });

  const unsubscribeMonitorPaused = subscribeAndroidMonitorPaused(() => {
    void runtime.runPromiseExit(
      saveMobilePreferences.run(appAtomRegistry, { backgroundMonitorEnabled: false }),
    );
    notifyMonitorStatusListeners();
  });

  const unsubscribeMonitorRunningChanged = subscribeAndroidMonitorRunningChanged(() => {
    notifyMonitorStatusListeners();
  });

  void refreshLocalNotificationsPermission();

  return () => {
    syncMonitorNow = null;
    unsubscribeCatalog();
    unsubscribePreferences();
    unsubscribeCloudRegistration();
    unsubscribeServerConfigs();
    appStateSub.remove();
    unsubscribeMonitorPaused();
    unsubscribeMonitorRunningChanged();
    for (const entry of watched.values()) {
      entry.unsubscribe();
    }
    watched.clear();
    if (Platform.OS === "android") {
      updateAndroidLocalMonitor(false, {});
    }
  };
}
