import type {
  WakaTimeHeartbeatDeliveryStatus,
  WakaTimeHeartbeatSource,
  WakaTimeRecentHeartbeat,
} from "@harpia/contracts";

export interface HeartbeatProjectSummary {
  readonly project: string;
  readonly count: number;
  readonly share: number;
  readonly sent: number;
  readonly queued: number;
  readonly error: number;
  readonly writes: number;
  readonly bySource: Readonly<Record<WakaTimeHeartbeatSource, number>>;
  readonly topBranch: string | null;
  readonly topLanguage: string | null;
  readonly lastSeenIso: string;
}

export interface HeartbeatTimelineBucket {
  readonly startMs: number;
  readonly endMs: number;
  readonly total: number;
  readonly sent: number;
  readonly queued: number;
  readonly error: number;
  readonly byProject: ReadonlyArray<{
    readonly project: string;
    readonly count: number;
  }>;
}

export interface HeartbeatBreakdownItem {
  readonly key: string;
  readonly count: number;
  readonly share: number;
}

export interface HeartbeatAnalytics {
  readonly total: number;
  readonly sent: number;
  readonly queued: number;
  readonly error: number;
  readonly deliveryRate: number;
  readonly writes: number;
  readonly reads: number;
  readonly spanMinutes: number;
  readonly bucketSizeMinutes: number;
  readonly projectOrder: ReadonlyArray<string>;
  readonly projects: ReadonlyArray<HeartbeatProjectSummary>;
  readonly timeline: ReadonlyArray<HeartbeatTimelineBucket>;
  readonly sources: ReadonlyArray<{
    readonly source: WakaTimeHeartbeatSource;
    readonly count: number;
    readonly share: number;
  }>;
  readonly categories: ReadonlyArray<HeartbeatBreakdownItem>;
  readonly languages: ReadonlyArray<HeartbeatBreakdownItem>;
}

const UNKNOWN_PROJECT_KEY = "__unknown__";
export const UNKNOWN_PROJECT_SENTINEL = UNKNOWN_PROJECT_KEY;

function projectKeyFor(hb: WakaTimeRecentHeartbeat): string {
  const trimmed = hb.project?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : UNKNOWN_PROJECT_KEY;
}

function topCountKey(counts: ReadonlyMap<string, number>): string | null {
  let bestKey: string | null = null;
  let bestCount = 0;
  for (const [key, count] of counts) {
    if (count > bestCount) {
      bestKey = key;
      bestCount = count;
    }
  }
  return bestKey;
}

function pickBucketSizeMinutes(spanMinutes: number): number {
  if (spanMinutes <= 15) return 1;
  if (spanMinutes <= 60) return 5;
  if (spanMinutes <= 180) return 15;
  if (spanMinutes <= 720) return 30;
  return 60;
}

export function buildHeartbeatAnalytics(
  heartbeats: ReadonlyArray<WakaTimeRecentHeartbeat>,
  projectFilter: string | null = null,
): HeartbeatAnalytics {
  const allProjectCounts = new Map<string, number>();
  for (const hb of heartbeats) {
    const key = projectKeyFor(hb);
    allProjectCounts.set(key, (allProjectCounts.get(key) ?? 0) + 1);
  }
  const projectOrder = [...allProjectCounts.entries()]
    .toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key]) => key);

  const filtered =
    projectFilter === null
      ? heartbeats
      : heartbeats.filter((hb) => projectKeyFor(hb) === projectFilter);

  const total = filtered.length;
  let sent = 0;
  let queued = 0;
  let error = 0;
  let writes = 0;

  const sourceCounts: Record<WakaTimeHeartbeatSource, number> = {
    agent: 0,
    active_chat: 0,
    file: 0,
    manual: 0,
  };
  const categoryCounts = new Map<string, number>();
  const languageCounts = new Map<string, number>();

  interface MutableProjectAcc {
    count: number;
    sent: number;
    queued: number;
    error: number;
    writes: number;
    bySource: Record<WakaTimeHeartbeatSource, number>;
    branches: Map<string, number>;
    languages: Map<string, number>;
    lastSeenIso: string;
    lastSeenMs: number;
  }

  const projectMap = new Map<string, MutableProjectAcc>();
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;

  const parsedEntries: Array<{ hb: WakaTimeRecentHeartbeat; ms: number; project: string }> = [];

  for (const hb of filtered) {
    const ms = Date.parse(hb.time);
    const validMs = Number.isFinite(ms) ? ms : 0;
    if (validMs > 0) {
      if (validMs < minMs) minMs = validMs;
      if (validMs > maxMs) maxMs = validMs;
    }

    const project = projectKeyFor(hb);
    parsedEntries.push({ hb, ms: validMs, project });

    if (hb.status === "sent") sent += 1;
    else if (hb.status === "queued") queued += 1;
    else error += 1;

    if (hb.isWrite) writes += 1;
    sourceCounts[hb.source] += 1;

    const category = hb.category.trim();
    if (category.length > 0) {
      categoryCounts.set(category, (categoryCounts.get(category) ?? 0) + 1);
    }
    const language = hb.language?.trim();
    if (language && language.length > 0) {
      languageCounts.set(language, (languageCounts.get(language) ?? 0) + 1);
    }

    let acc = projectMap.get(project);
    if (!acc) {
      acc = {
        count: 0,
        sent: 0,
        queued: 0,
        error: 0,
        writes: 0,
        bySource: { agent: 0, active_chat: 0, file: 0, manual: 0 },
        branches: new Map(),
        languages: new Map(),
        lastSeenIso: hb.time,
        lastSeenMs: validMs,
      };
      projectMap.set(project, acc);
    }
    acc.count += 1;
    if (hb.status === "sent") acc.sent += 1;
    else if (hb.status === "queued") acc.queued += 1;
    else acc.error += 1;
    if (hb.isWrite) acc.writes += 1;
    acc.bySource[hb.source] += 1;
    if (hb.branch && hb.branch.trim().length > 0) {
      acc.branches.set(hb.branch, (acc.branches.get(hb.branch) ?? 0) + 1);
    }
    if (language && language.length > 0) {
      acc.languages.set(language, (acc.languages.get(language) ?? 0) + 1);
    }
    if (validMs >= acc.lastSeenMs) {
      acc.lastSeenMs = validMs;
      acc.lastSeenIso = hb.time;
    }
  }

  const projects: HeartbeatProjectSummary[] = [...projectMap.entries()]
    .map(([project, acc]) => ({
      project,
      count: acc.count,
      share: total > 0 ? acc.count / total : 0,
      sent: acc.sent,
      queued: acc.queued,
      error: acc.error,
      writes: acc.writes,
      bySource: acc.bySource,
      topBranch: topCountKey(acc.branches),
      topLanguage: topCountKey(acc.languages),
      lastSeenIso: acc.lastSeenIso,
    }))
    .toSorted((a, b) => b.count - a.count || a.project.localeCompare(b.project));

  const spanMinutes =
    Number.isFinite(minMs) && Number.isFinite(maxMs) && maxMs >= minMs
      ? Math.max(1, Math.round((maxMs - minMs) / 60_000))
      : 0;
  const bucketSizeMinutes = pickBucketSizeMinutes(spanMinutes);
  const bucketMs = bucketSizeMinutes * 60_000;

  const timeline: HeartbeatTimelineBucket[] = [];
  if (Number.isFinite(minMs) && Number.isFinite(maxMs) && parsedEntries.length > 0) {
    const alignedEnd = Math.floor(maxMs / bucketMs) * bucketMs + bucketMs;
    const rawStart = Math.floor(minMs / bucketMs) * bucketMs;
    const minBucketCount = 8;
    const maxBucketCount = 24;
    const spanBuckets = Math.max(1, Math.ceil((alignedEnd - rawStart) / bucketMs));
    const bucketCount = Math.min(maxBucketCount, Math.max(minBucketCount, spanBuckets));
    const alignedStart = alignedEnd - bucketCount * bucketMs;

    const buckets = Array.from({ length: bucketCount }, (_, idx) => ({
      startMs: alignedStart + idx * bucketMs,
      endMs: alignedStart + (idx + 1) * bucketMs,
      total: 0,
      sent: 0,
      queued: 0,
      error: 0,
      projectCounts: new Map<string, number>(),
    }));

    for (const entry of parsedEntries) {
      if (entry.ms <= 0) continue;
      const idx = Math.min(
        bucketCount - 1,
        Math.max(0, Math.floor((entry.ms - alignedStart) / bucketMs)),
      );
      const bucket = buckets[idx];
      if (!bucket) continue;
      bucket.total += 1;
      const status: WakaTimeHeartbeatDeliveryStatus = entry.hb.status;
      if (status === "sent") bucket.sent += 1;
      else if (status === "queued") bucket.queued += 1;
      else bucket.error += 1;
      bucket.projectCounts.set(entry.project, (bucket.projectCounts.get(entry.project) ?? 0) + 1);
    }

    for (const bucket of buckets) {
      const byProject = [...bucket.projectCounts.entries()]
        .map(([project, count]) => ({ project, count }))
        .toSorted((a, b) => {
          const ia = projectOrder.indexOf(a.project);
          const ib = projectOrder.indexOf(b.project);
          return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
        });
      timeline.push({
        startMs: bucket.startMs,
        endMs: bucket.endMs,
        total: bucket.total,
        sent: bucket.sent,
        queued: bucket.queued,
        error: bucket.error,
        byProject,
      });
    }
  }

  const sourceOrder: ReadonlyArray<WakaTimeHeartbeatSource> = [
    "agent",
    "active_chat",
    "file",
    "manual",
  ];
  const sources = sourceOrder.map((source) => ({
    source,
    count: sourceCounts[source],
    share: total > 0 ? sourceCounts[source] / total : 0,
  }));

  const categories = [...categoryCounts.entries()]
    .map(([key, count]) => ({ key, count, share: total > 0 ? count / total : 0 }))
    .toSorted((a, b) => b.count - a.count || a.key.localeCompare(b.key))
    .slice(0, 6);

  const languages = [...languageCounts.entries()]
    .map(([key, count]) => ({ key, count, share: total > 0 ? count / total : 0 }))
    .toSorted((a, b) => b.count - a.count || a.key.localeCompare(b.key))
    .slice(0, 6);

  return {
    total,
    sent,
    queued,
    error,
    deliveryRate: total > 0 ? Math.round((sent / total) * 100) : 100,
    writes,
    reads: Math.max(0, total - writes),
    spanMinutes,
    bucketSizeMinutes,
    projectOrder,
    projects,
    timeline,
    sources,
    categories,
    languages,
  };
}
