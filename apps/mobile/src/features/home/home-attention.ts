import type { EnvironmentThreadShell } from "@harpia/client-runtime/state/shell";
import { effectiveSnoozed } from "@harpia/client-runtime/state/thread-settled";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@harpia/client-runtime/state/thread-status";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { formatThreadMessagePreview } from "../agent-awareness/threadPreview";
import { resolveThreadListV2WokeAt } from "../threads/threadListV2";

export type HomeAttentionKind =
  | "approval"
  | "input"
  | "request"
  | "failed"
  | "limited"
  | "woke"
  | "done"
  | "ready";

export type HomeNeedsAttentionKind = Exclude<HomeAttentionKind, "ready">;

export interface HomeAttentionItem<Kind extends HomeAttentionKind = HomeAttentionKind> {
  readonly thread: EnvironmentThreadShell;
  readonly threadKey: string;
  readonly kind: Kind;
  /** Lower number = higher urgency (0 = approval, 6 = unseen done, 7 = seen ready). */
  readonly priority: number;
  readonly errorSnippet: string | null;
  readonly previewSnippet: string | null;
  readonly activityTimestampMs: number;
}

export type HomeQuickFilter = "all" | "needs_you" | "working" | "done";

export interface HomePulse {
  readonly attention: ReadonlyArray<HomeAttentionItem<HomeNeedsAttentionKind>>;
  readonly working: ReadonlyArray<EnvironmentThreadShell>;
  readonly done: ReadonlyArray<HomeAttentionItem>;
  readonly urgentCount: number;
  readonly workingCount: number;
  readonly doneCount: number;
}

const ATTENTION_PRIORITY: Readonly<Record<HomeAttentionKind, number>> = {
  approval: 0,
  input: 1,
  request: 2,
  failed: 3,
  limited: 4,
  woke: 5,
  done: 6,
  ready: 7,
};

function threadTimestampMs(thread: EnvironmentThreadShell): number {
  const candidates = [
    thread.latestRun?.completedAt,
    thread.latestRun?.requestedAt,
    thread.updatedAt,
    thread.createdAt,
  ];
  for (const value of candidates) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

export function classifyAttentionKind(
  thread: EnvironmentThreadShell,
  now: string,
): HomeNeedsAttentionKind | null {
  if (thread.archivedAt !== null) return null;
  if (effectiveSnoozed(thread, { now })) return null;
  const status: ThreadListStatus = resolveThreadListRowStatus(thread);
  if (status === "approval") return "approval";
  if (status === "input") return "input";
  if (status === "request") return "request";
  if (thread.settledOverride === "settled") return null;
  if (status === "failed") return "failed";
  if (status === "limited") return "limited";
  if (status === "ready") {
    if (resolveThreadListV2WokeAt(thread, { now }) !== null) return "woke";
    if (hasUnseenCompletion(thread)) return "done";
  }
  return null;
}

function isFinishedReadyThread(thread: EnvironmentThreadShell, now: string): boolean {
  if (thread.archivedAt !== null) return false;
  if (thread.settledOverride === "settled") return false;
  if (effectiveSnoozed(thread, { now })) return false;
  return resolveThreadListRowStatus(thread) === "ready";
}

export function isThreadActivelyWorking(thread: EnvironmentThreadShell, now: string): boolean {
  if (thread.archivedAt !== null) return false;
  if (effectiveSnoozed(thread, { now })) return false;
  const status = resolveThreadListStatus(thread);
  return status === "preparing" || status === "working" || status === "waiting";
}

function buildAttentionItem<Kind extends HomeAttentionKind>(
  thread: EnvironmentThreadShell,
  kind: Kind,
): HomeAttentionItem<Kind> {
  const errorSnippet =
    (kind === "failed" || kind === "limited") && thread.runtime?.lastError
      ? thread.runtime.lastError.trim()
      : null;
  const previewSnippet =
    errorSnippet && errorSnippet.length > 0
      ? null
      : formatThreadMessagePreview(thread.latestVisibleMessage, 140);
  return {
    thread,
    threadKey: scopedThreadKey(thread.environmentId, thread.id),
    kind,
    priority: ATTENTION_PRIORITY[kind],
    errorSnippet: errorSnippet && errorSnippet.length > 0 ? errorSnippet : null,
    previewSnippet,
    activityTimestampMs: threadTimestampMs(thread),
  };
}

function compareAttentionItems(left: HomeAttentionItem, right: HomeAttentionItem): number {
  if (left.priority !== right.priority) return left.priority - right.priority;
  return right.activityTimestampMs - left.activityTimestampMs;
}

export function computeHomePulse(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  now: string,
): HomePulse {
  const attention: HomeAttentionItem<HomeNeedsAttentionKind>[] = [];
  const working: EnvironmentThreadShell[] = [];
  const done: HomeAttentionItem[] = [];

  for (const thread of threads) {
    const kind = classifyAttentionKind(thread, now);
    if (kind !== null) {
      const item = buildAttentionItem(thread, kind);
      attention.push(item);
      if (kind === "done" || kind === "woke") {
        done.push(item);
      }
      continue;
    }
    if (isThreadActivelyWorking(thread, now)) {
      working.push(thread);
      continue;
    }
    if (isFinishedReadyThread(thread, now)) {
      done.push(buildAttentionItem(thread, "ready"));
    }
  }

  attention.sort(compareAttentionItems);
  done.sort(compareAttentionItems);
  working.sort((left, right) => threadTimestampMs(right) - threadTimestampMs(left));

  const urgentCount = attention.filter(
    (item) => item.kind !== "done" && item.kind !== "woke",
  ).length;

  return {
    attention,
    working,
    done,
    urgentCount,
    workingCount: working.length,
    doneCount: done.length,
  };
}

/**
 * Picks the highest-urgency thread needing user attention outside `currentThreadKey`,
 * plus how many total other threads are waiting so in-thread triage can show "Next (N)".
 */
export function selectNextAttentionThread(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  currentThreadKey: string,
  now: string,
): {
  readonly next: HomeAttentionItem<HomeNeedsAttentionKind> | null;
  readonly remainingCount: number;
} {
  const pulse = computeHomePulse(threads, now);
  const others = pulse.attention.filter((item) => item.threadKey !== currentThreadKey);
  return {
    next: others[0] ?? null,
    remainingCount: others.length,
  };
}
