import type { EnvironmentThreadShell } from "@harpia/client-runtime/state/models";
import {
  effectiveSnoozed,
  type ThreadSnoozeShell,
} from "@harpia/client-runtime/state/thread-settled";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@harpia/client-runtime/state/thread-status";
import { monitorHoldsWakeCompletion } from "@harpia/shared/orchestrationV2PendingBackgroundWork";
import type { OrchestrationV2ThreadShell } from "@harpia/contracts";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";

export type LocalThreadAlertKind =
  | "approval"
  | "input"
  | "request"
  | "failed"
  | "limited"
  | "completion";

export interface LocalThreadNotificationObservation {
  readonly status: ThreadListStatus;
  /** Dedup key for attention states (`status:requestId` or `runId:status`). */
  readonly attention: string | null;
  readonly requestId: string | null;
  readonly settled: boolean;
  readonly completedAt: number | null;
  readonly backgroundWake: boolean;
}

export interface LocalThreadNotificationDescriptor {
  readonly kind: LocalThreadAlertKind;
  readonly alertKey: string;
  readonly title: string;
  readonly body: string;
  readonly path: string;
  readonly actionLabel: string;
}

export function isSnoozedForLocalNotification(
  thread: ThreadSnoozeShell,
  completedAt: number | null,
  now: number,
): boolean {
  if (effectiveSnoozed(thread, { now: new Date(now).toISOString() })) return true;
  if (completedAt === null) return false;
  if (thread.snoozedAt != null && completedAt < Date.parse(thread.snoozedAt)) return false;
  return effectiveSnoozed(thread, { now: new Date(completedAt).toISOString() });
}

export function extractThreadRequestId(
  rawThread: Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest">,
  thread: Pick<EnvironmentThreadShell, "hasPendingApprovals" | "hasPendingUserInput">,
): string | null {
  const ownRequestId = rawThread.pendingRuntimeRequest?.id ?? null;
  if (thread.hasPendingApprovals) return ownRequestId;
  if (thread.hasPendingUserInput) return ownRequestId;
  return null;
}

export function buildLocalNotificationObservation(
  rawThread: OrchestrationV2ThreadShell,
  thread: EnvironmentThreadShell,
): LocalThreadNotificationObservation {
  let status = resolveThreadListStatus(thread);
  if (status === "ready" && thread.latestRun?.status === "failed") {
    status = "failed";
  }
  const needsAttention =
    status === "approval" ||
    status === "input" ||
    status === "request" ||
    status === "failed" ||
    status === "limited";
  const requestId = needsAttention ? extractThreadRequestId(rawThread, thread) : null;
  const attention = !needsAttention
    ? null
    : requestId !== null
      ? `${status}:${requestId}`
      : `${thread.latestRun?.runId ?? ""}:${status}`;
  const completed = status === "ready" && thread.latestRun?.status === "completed";
  const settled = completed && !monitorHoldsWakeCompletion(rawThread);
  const parsedCompletedAt = Date.parse(thread.latestRun?.completedAt ?? "");
  const completedAt = Number.isFinite(parsedCompletedAt) ? parsedCompletedAt : null;

  return {
    status,
    attention,
    requestId,
    settled,
    completedAt: settled ? completedAt : null,
    backgroundWake: rawThread.latestRunBackgroundWake === true,
  };
}

export function alertKindForStatus(status: ThreadListStatus): LocalThreadAlertKind | null {
  switch (status) {
    case "approval":
      return "approval";
    case "input":
      return "input";
    case "request":
      return "request";
    case "failed":
      return "failed";
    case "limited":
      return "limited";
    default:
      return null;
  }
}

export function shouldDeliverLocalAlertKind(
  kind: LocalThreadAlertKind,
  onlyWhenNeeded: boolean,
): boolean {
  if (!onlyWhenNeeded) return true;
  return kind !== "completion";
}

export type AndroidMonitorSyncDecision = "defer" | "stop" | "run";

export function resolveAndroidMonitorSyncDecision(input: {
  readonly osPermissionGranted: boolean | null;
  readonly catalogReady: boolean;
  readonly prefsLoaded: boolean;
  readonly pendingUserPause?: boolean;
  readonly localEnabled: boolean;
  readonly backgroundMonitorEnabled: boolean;
  readonly uncoveredEnvironmentCount: number;
}): AndroidMonitorSyncDecision {
  if (
    input.osPermissionGranted === null ||
    !input.catalogReady ||
    !input.prefsLoaded ||
    input.pendingUserPause === true
  ) {
    return "defer";
  }
  return input.osPermissionGranted &&
    input.localEnabled &&
    input.backgroundMonitorEnabled &&
    input.uncoveredEnvironmentCount > 0
    ? "run"
    : "stop";
}

export type InlineReplyDisposition = "send" | "wait" | "drop";

export function resolveInlineReplyDisposition(input: {
  readonly scopeDenied: boolean;
  readonly catalogReady: boolean;
  readonly environmentExists: boolean;
  readonly hasThread: boolean;
  readonly shellLiveWithSnapshot: boolean;
}): InlineReplyDisposition {
  if (input.scopeDenied) return "drop";
  if (!input.catalogReady) return "wait";
  if (!input.environmentExists) return "drop";
  if (input.shellLiveWithSnapshot && !input.hasThread) return "drop";
  return "send";
}

export function encodeLocalThreadPath(environmentId: string, threadId: string): string {
  return `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}

export function createLocalThreadNotificationGate<Key>(
  notify: (key: Key, kind: LocalThreadAlertKind) => void,
) {
  const handledCompletions = new Map<Key, number>();
  const attendedRequests = new Map<Key, Set<string>>();

  const recordHandled = (key: Key, at: number | null) => {
    if (at !== null && at > (handledCompletions.get(key) ?? -Infinity)) {
      handledCompletions.set(key, at);
    }
  };

  const attend = (
    key: Key,
    prior: LocalThreadNotificationObservation | undefined,
    next: LocalThreadNotificationObservation,
  ): boolean => {
    if (next.attention === null) {
      attendedRequests.delete(key);
      return false;
    }
    if (next.requestId === null) {
      return next.attention !== prior?.attention;
    }
    const seen = attendedRequests.get(key);
    if (seen?.has(next.attention)) return false;
    if (seen) seen.add(next.attention);
    else attendedRequests.set(key, new Set([next.attention]));
    return true;
  };

  return {
    observe(
      key: Key,
      prior: LocalThreadNotificationObservation | undefined,
      next: LocalThreadNotificationObservation,
      options: { readonly archived: boolean; readonly quiet: boolean; readonly snoozed: boolean },
    ): void {
      const silenced = options.archived || options.quiet || options.snoozed;
      if (!prior || silenced) {
        recordHandled(key, next.completedAt);
      }
      const freshAttention = attend(key, prior, next);
      if (!prior || options.archived) return;
      if (freshAttention) {
        const kind = alertKindForStatus(next.status);
        if (kind !== null) notify(key, kind);
        return;
      }
      if (silenced) return;
      const at = next.completedAt;
      if (!next.settled || at === null || at <= (handledCompletions.get(key) ?? -Infinity)) {
        return;
      }
      handledCompletions.set(key, at);
      notify(key, "completion");
    },
    retain(keys: ReadonlySet<Key>): void {
      for (const key of handledCompletions.keys()) {
        if (!keys.has(key)) handledCompletions.delete(key);
      }
      for (const key of attendedRequests.keys()) {
        if (!keys.has(key)) attendedRequests.delete(key);
      }
    },
    clear(): void {
      handledCompletions.clear();
      attendedRequests.clear();
    },
  };
}

export interface LocalMonitorThreadSummary {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly projectName: string;
  readonly status: ThreadListStatus;
  readonly updatedAtMs: number;
}

const MONITOR_PRIORITY: Readonly<Partial<Record<ThreadListStatus, number>>> = {
  approval: 0,
  input: 1,
  request: 2,
  failed: 3,
  limited: 4,
  preparing: 5,
  working: 6,
  waiting: 7,
};

// Wire tokens parsed by Android's `ActivityPhase.forStatus` in AgentActivityPresentation.kt.
const MONITOR_STATUS_TOKEN: Readonly<Partial<Record<ThreadListStatus, string>>> = {
  approval: "Approval",
  input: "Input",
  request: "Approval",
  failed: "Failed",
  limited: "Failed",
  preparing: "Connecting",
  working: "Working",
  waiting: "Waiting",
};
const MONITOR_DONE_TOKEN = "Done";

function monitorStatusLabel(status: ThreadListStatus): string {
  return MONITOR_STATUS_TOKEN[status] ?? MONITOR_DONE_TOKEN;
}

function monitorPhase(status: ThreadListStatus): string {
  switch (status) {
    case "approval":
    case "request":
      return "waiting_for_approval";
    case "input":
      return "waiting_for_input";
    case "failed":
    case "limited":
      return "failed";
    case "preparing":
      return "starting";
    case "working":
      return "running";
    case "waiting":
      return "stale";
    default:
      return "completed";
  }
}

function sanitizeLineField(value: string): string {
  return value.replace(/[\t\r\n]+/g, " ").trim();
}

/**
 * Builds the Kotlin `ActivityPresentation` data map for Android's `AgentMonitorService`
 * foreground notification / Android 16 Live Update chip.
 */
export function buildAndroidLocalMonitorPayload(
  threads: ReadonlyArray<LocalMonitorThreadSummary>,
  connectedEnvironmentCount: number,
): Record<string, string> {
  const relevant = [...threads]
    .filter((thread) => MONITOR_PRIORITY[thread.status] !== undefined)
    .sort((left, right) => {
      const priorityDiff =
        (MONITOR_PRIORITY[left.status] ?? 99) - (MONITOR_PRIORITY[right.status] ?? 99);
      if (priorityDiff !== 0) return priorityDiff;
      return right.updatedAtMs - left.updatedAtMs;
    });

  if (relevant.length === 0) {
    return {
      active: "false",
      activity_body:
        connectedEnvironmentCount > 0
          ? m(msg("Listening for approvals, questions, and finished turns"))
          : m(msg("Waiting for environment connection")),
    };
  }

  const attentionCount = relevant.filter(
    (thread) =>
      thread.status === "approval" || thread.status === "input" || thread.status === "request",
  ).length;
  const activeCount = relevant.filter(
    (thread) => thread.status !== "failed" && thread.status !== "limited",
  ).length;
  const top = relevant[0]!;
  const data: Record<string, string> = {
    active: activeCount > 0 ? "true" : "false",
    activity_phase: monitorPhase(top.status),
    activity_path: encodeLocalThreadPath(top.environmentId, top.threadId),
    activity_active_count: String(activeCount),
    activity_attention_count: String(attentionCount),
  };

  relevant.slice(0, 5).forEach((thread, index) => {
    const status = monitorStatusLabel(thread.status);
    const title = sanitizeLineField(thread.title) || m(msg("Untitled thread"));
    const project = sanitizeLineField(thread.projectName);
    data[`activity_line_${index}`] = `${status}\t${title}\t${project}`;
  });

  return data;
}
