import type { OrchestrationV2ThreadShell } from "@harpia/contracts";
import * as DateTime from "effect/DateTime";

export interface TelemetrySessionListItem {
  readonly id: string;
  readonly title: string;
  readonly projectId: string;
  readonly projectName: string | null;
  readonly lastActivityMs: number;
  readonly isActive: boolean;
  readonly isRunning: boolean;
}

export interface GroupedTelemetrySessions {
  readonly active: readonly TelemetrySessionListItem[];
  readonly history: readonly TelemetrySessionListItem[];
  readonly all: readonly TelemetrySessionListItem[];
}

export function normalizeSessionSearchText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

export function getThreadLastActivityMs(thread: OrchestrationV2ThreadShell): number {
  const candidates = [
    thread.latestRunCompletedAt,
    thread.latestRunStartedAt,
    thread.latestRunRequestedAt,
    thread.latestUserMessageAt,
    thread.updatedAt,
    thread.createdAt,
  ];
  let latest = 0;
  for (const dt of candidates) {
    if (dt === null || dt === undefined) continue;
    const ms = DateTime.toEpochMillis(dt);
    if (ms > latest) {
      latest = ms;
    }
  }
  return latest;
}

export function isRunningSessionThread(thread: OrchestrationV2ThreadShell): boolean {
  return thread.activeRunId !== null || thread.activityRunStatus !== null;
}

export function isActiveSessionThread(thread: OrchestrationV2ThreadShell): boolean {
  if (isRunningSessionThread(thread)) return true;
  if (thread.archivedAt !== null) return false;
  if (thread.settledOverride === "settled") return false;
  if (thread.settledAt !== null && thread.settledOverride !== "active") return false;
  return true;
}

export function formatCompactRelativeTime(timestampMs: number, nowMs: number = Date.now()): string {
  if (timestampMs <= 0) return "";
  const diffSeconds = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSeconds < 60) return "now";
  const minutes = Math.floor(diffSeconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days}d`;
  const weeks = Math.floor(days / 7);
  if (weeks < 8) return `${weeks}w`;
  const months = Math.floor(days / 30);
  return `${months}mo`;
}

export function buildProjectNameMap(
  projects: readonly {
    readonly id: string;
    readonly environmentId: string;
    readonly title: string;
  }[],
  environmentId: string | null,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const project of projects) {
    if (environmentId !== null && project.environmentId !== environmentId) continue;
    const label = project.title.trim();
    if (label.length > 0) {
      map.set(project.id, label);
    }
  }
  return map;
}

export function buildTelemetrySessionList(
  threads: readonly OrchestrationV2ThreadShell[],
  projectNames: ReadonlyMap<string, string>,
  query: string,
): GroupedTelemetrySessions {
  const tokens = normalizeSessionSearchText(query)
    .split(/\s+/)
    .filter((token) => token.length > 0);

  const items: TelemetrySessionListItem[] = [];
  for (const thread of threads) {
    if (thread.deletedAt !== null) continue;
    const title = thread.title.trim() || "Untitled session";
    const projectName = projectNames.get(thread.projectId) ?? null;

    if (tokens.length > 0) {
      const searchableTitle = normalizeSessionSearchText(title);
      const searchableProject = projectName ? normalizeSessionSearchText(projectName) : "";
      const searchableId = thread.id.toLowerCase();
      const matched = tokens.every(
        (token) =>
          searchableTitle.includes(token) ||
          searchableProject.includes(token) ||
          searchableId.includes(token),
      );
      if (!matched) continue;
    }

    items.push({
      id: thread.id,
      title,
      projectId: thread.projectId,
      projectName,
      lastActivityMs: getThreadLastActivityMs(thread),
      isActive: isActiveSessionThread(thread),
      isRunning: isRunningSessionThread(thread),
    });
  }

  const active = items
    .filter((item) => item.isActive)
    .toSorted((a, b) => {
      if (a.isRunning !== b.isRunning) return a.isRunning ? -1 : 1;
      return b.lastActivityMs - a.lastActivityMs;
    });

  const history = items
    .filter((item) => !item.isActive)
    .toSorted((a, b) => b.lastActivityMs - a.lastActivityMs);

  return {
    active,
    history,
    all: [...active, ...history],
  };
}

export function buildDefaultScopeName(prefix: string = "snapshot", now: Date = new Date()): string {
  const safePrefix =
    prefix
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "snapshot";
  const stamp = now.toISOString().toLowerCase().replace(/[:.]/g, "-").slice(0, 16);
  return `${safePrefix}-${stamp}`;
}
