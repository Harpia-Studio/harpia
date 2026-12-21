import type { WakaTimeHeartbeatSource, WakaTimeRecentHeartbeat } from "@harpia/contracts";
import { part, plural, T, useGT } from "gt-react";
import {
  ActivityIcon,
  BarChart3Icon,
  FilterXIcon,
  FolderGit2Icon,
  LayersIcon,
  ListIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "../../../lib/utils";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { ToggleGroup, ToggleGroupItem } from "../../ui/toggle-group";
import {
  buildHeartbeatAnalytics,
  type HeartbeatTimelineBucket,
  UNKNOWN_PROJECT_SENTINEL,
} from "./wakatimeHeartbeatStats";

type HeartbeatViewMode = "timeline" | "projects" | "sources" | "log";

const SERIES_BAR_CLASSES = [
  "bg-primary",
  "bg-success",
  "bg-warning",
  "bg-info",
  "bg-foreground/55",
  "bg-muted-foreground/50",
] as const;

const SOURCE_BAR_CLASSES: Readonly<Record<WakaTimeHeartbeatSource, string>> = {
  agent: "bg-primary",
  active_chat: "bg-info",
  file: "bg-success",
  manual: "bg-muted-foreground/60",
};

function fileBasename(filePath: string): string {
  const normalized = filePath.replaceAll("\\", "/").replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  return idx === -1 ? normalized : normalized.slice(idx + 1);
}

function formatClock(msOrIso: number | string, withSeconds = false): string {
  const date = typeof msOrIso === "number" ? new Date(msOrIso) : new Date(msOrIso);
  if (Number.isNaN(date.getTime())) return typeof msOrIso === "string" ? msOrIso : "";
  return date.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    ...(withSeconds ? { second: "2-digit" } : {}),
  });
}

function seriesClassForProject(projectOrder: ReadonlyArray<string>, project: string): string {
  const idx = projectOrder.indexOf(project);
  return SERIES_BAR_CLASSES[(idx === -1 ? 0 : idx) % SERIES_BAR_CLASSES.length] ?? "bg-primary";
}

function formatPercent(share: number): string {
  return `${Math.round(share * 100)}%`;
}

export function WakaTimeHeartbeatChart({
  heartbeats,
  sentCountSession,
  canSendTest,
  sendingTest,
  onSendTestHeartbeat,
}: {
  readonly heartbeats: ReadonlyArray<WakaTimeRecentHeartbeat>;
  readonly sentCountSession: number;
  readonly canSendTest: boolean;
  readonly sendingTest: boolean;
  readonly onSendTestHeartbeat: () => void;
}) {
  const gt = useGT();
  const [view, setView] = useState<HeartbeatViewMode>("timeline");
  const [selectedProject, setSelectedProject] = useState<string | null>(null);
  const [hoveredBucketIndex, setHoveredBucketIndex] = useState<number | null>(null);
  const [showAllLogs, setShowAllLogs] = useState(false);

  const projectDisplayName = (key: string): string =>
    key === UNKNOWN_PROJECT_SENTINEL ? gt`Unknown` : key;

  const sourceLabel = (source: WakaTimeHeartbeatSource): string => {
    switch (source) {
      case "agent":
        return gt`AI agent`;
      case "active_chat":
        return gt`Open chat`;
      case "file":
        return gt`File edit`;
      case "manual":
        return gt`Manual`;
    }
  };

  const activeProjectFilter =
    selectedProject !== null &&
    heartbeats.some((hb) => (hb.project?.trim() || UNKNOWN_PROJECT_SENTINEL) === selectedProject)
      ? selectedProject
      : null;

  const analytics = buildHeartbeatAnalytics(heartbeats, activeProjectFilter);
  const filteredHeartbeats =
    activeProjectFilter === null
      ? heartbeats
      : heartbeats.filter(
          (hb) => (hb.project?.trim() || UNKNOWN_PROJECT_SENTINEL) === activeProjectFilter,
        );

  const toggleProjectFilter = (projectKey: string) => {
    setSelectedProject((current) => (current === projectKey ? null : projectKey));
  };

  if (heartbeats.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-3 px-4 py-10 text-center">
        <div className="flex size-10 items-center justify-center rounded-lg border border-border/60 bg-muted/40 text-muted-foreground">
          <ActivityIcon className="size-4.5" />
        </div>
        <div className="space-y-1">
          <p className="text-sm font-medium text-foreground">
            <T>No heartbeats recorded in this session</T>
          </p>
          <p className="max-w-md text-pretty text-xs text-muted-foreground">
            <T>
              Activity charts and live logs appear automatically as you chat, edit files, or run
              agents.
            </T>
          </p>
        </div>
        {canSendTest ? (
          <Button size="xs" variant="outline" disabled={sendingTest} onClick={onSendTestHeartbeat}>
            <ActivityIcon className="size-3.5" />
            <T>Send test heartbeat</T>
          </Button>
        ) : null}
      </div>
    );
  }

  const maxBucketTotal = Math.max(1, ...analytics.timeline.map((bucket) => bucket.total));
  const inspectedBucket: HeartbeatTimelineBucket | null =
    hoveredBucketIndex !== null
      ? (analytics.timeline[hoveredBucketIndex] ?? null)
      : (analytics.timeline.findLast((bucket) => bucket.total > 0) ?? null);

  const visibleLogs = showAllLogs ? filteredHeartbeats : filteredHeartbeats.slice(0, 15);
  const writeRatio =
    analytics.total > 0 ? Math.round((analytics.writes / analytics.total) * 100) : 0;

  return (
    <div className="divide-y divide-border/50">
      <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-3 sm:px-4">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
          <div className="space-y-0.5">
            <div className="text-2xs text-muted-foreground">
              <T>Captured</T>
            </div>
            <div className="flex items-baseline gap-1.5 text-sm font-semibold tabular-nums text-foreground">
              <span>{analytics.total}</span>
              {sentCountSession > analytics.total && activeProjectFilter === null ? (
                <span className="text-2xs font-normal text-muted-foreground">
                  {gt`of ${{ count: sentCountSession }}`}
                </span>
              ) : null}
            </div>
          </div>

          <div className="space-y-0.5">
            <div className="text-2xs text-muted-foreground">
              <T>Projects</T>
            </div>
            <div className="text-sm font-semibold tabular-nums text-foreground">
              {analytics.projects.length}
            </div>
          </div>

          <div className="space-y-0.5">
            <div className="text-2xs text-muted-foreground">
              <T>Delivery</T>
            </div>
            <div className="flex items-center gap-1.5 text-sm font-semibold tabular-nums text-foreground">
              <span>{`${analytics.deliveryRate}%`}</span>
              {analytics.error > 0 ? (
                <Badge variant="error" size="sm">
                  {gt`${{ count: analytics.error }} err`}
                </Badge>
              ) : null}
              {analytics.queued > 0 ? (
                <Badge variant="warning" size="sm">
                  {gt`${{ count: analytics.queued }} queued`}
                </Badge>
              ) : null}
            </div>
          </div>

          <div className="space-y-0.5">
            <div className="text-2xs text-muted-foreground">
              <T>Window</T>
            </div>
            <div className="text-sm font-semibold tabular-nums text-foreground">
              {analytics.spanMinutes >= 60
                ? gt`${{ hours: Math.floor(analytics.spanMinutes / 60) }}h ${{ mins: analytics.spanMinutes % 60 }}m`
                : gt`${{ mins: analytics.spanMinutes }}m`}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeProjectFilter !== null ? (
            <Button size="xs" variant="outline" onClick={() => setSelectedProject(null)}>
              <FilterXIcon className="size-3" />
              <span className="max-w-32 truncate font-mono text-xs">
                {projectDisplayName(activeProjectFilter)}
              </span>
            </Button>
          ) : null}
          <ToggleGroup
            value={[view]}
            onValueChange={(next) => {
              const picked = next[0];
              if (
                picked === "timeline" ||
                picked === "projects" ||
                picked === "sources" ||
                picked === "log"
              ) {
                setView(picked);
              }
            }}
            aria-label={gt`Heartbeat view mode`}
          >
            <ToggleGroupItem value="timeline" aria-label={gt`Timeline view`}>
              <BarChart3Icon className="size-3.5" />
              <T>Timeline</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="projects" aria-label={gt`Projects view`}>
              <FolderGit2Icon className="size-3.5" />
              <T>Projects</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="sources" aria-label={gt`Sources view`}>
              <LayersIcon className="size-3.5" />
              <T>Sources</T>
            </ToggleGroupItem>
            <ToggleGroupItem value="log" aria-label={gt`Log view`}>
              <ListIcon className="size-3.5" />
              <T>Log</T>
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
      </div>

      {view === "timeline" ? (
        <div className="space-y-3 px-3 py-4 sm:px-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <div className="flex flex-wrap items-center gap-2 tabular-nums">
              {inspectedBucket ? (
                <>
                  <span className="font-medium text-foreground">
                    {`${formatClock(inspectedBucket.startMs)} – ${formatClock(inspectedBucket.endMs)}`}
                  </span>
                  <span>
                    {gt`${plural(
                      { count: inspectedBucket.total },
                      {
                        one: part`${{ count: inspectedBucket.total }} beat`,
                        other: part`${{ count: inspectedBucket.total }} beats`,
                      },
                    )}`}
                  </span>
                  {inspectedBucket.byProject.length > 0 ? (
                    <span className="hidden text-muted-foreground sm:inline">
                      {inspectedBucket.byProject
                        .slice(0, 3)
                        .map((item) => `${projectDisplayName(item.project)} (${item.count})`)
                        .join(" · ")}
                    </span>
                  ) : null}
                </>
              ) : (
                <T>Hover any bar to inspect a time bucket.</T>
              )}
            </div>
            <span className="tabular-nums text-2xs text-muted-foreground">
              {gt`${{ mins: analytics.bucketSizeMinutes }}m / bar`}
            </span>
          </div>

          <div className="relative rounded-lg border border-border/50 bg-background/50 px-3 pt-4 pb-2.5">
            <div className="pointer-events-none absolute inset-x-3 top-4 bottom-8 flex flex-col justify-between">
              <div className="flex items-center justify-between border-t border-dashed border-border/40 pt-0.5 text-3xs tabular-nums text-muted-foreground/70">
                <span>{maxBucketTotal}</span>
              </div>
              <div className="border-t border-dashed border-border/30" />
              <div className="border-t border-border/50" />
            </div>

            <div
              className="relative flex h-36 items-end gap-1 pt-2"
              onMouseLeave={() => setHoveredBucketIndex(null)}
            >
              {analytics.timeline.map((bucket, idx) => {
                const heightPct =
                  bucket.total > 0
                    ? Math.max(8, Math.round((bucket.total / maxBucketTotal) * 100))
                    : 0;
                const isActive = hoveredBucketIndex === idx;
                return (
                  <button
                    key={bucket.startMs}
                    type="button"
                    onMouseEnter={() => setHoveredBucketIndex(idx)}
                    onFocus={() => setHoveredBucketIndex(idx)}
                    aria-label={gt`${{ start: formatClock(bucket.startMs) }} to ${{ end: formatClock(bucket.endMs) }}: ${{ count: bucket.total }} beats`}
                    className={cn(
                      "group relative flex h-full flex-1 flex-col items-center justify-end rounded-t-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      isActive ? "bg-accent/35" : "hover:bg-accent/20",
                    )}
                  >
                    {bucket.total > 0 ? (
                      <div
                        className="flex w-full max-w-8 flex-col-reverse overflow-hidden rounded-t-xs transition-opacity"
                        style={{ height: `${heightPct}%` }}
                      >
                        {bucket.byProject.map((segment) => (
                          <span
                            key={segment.project}
                            className={cn(
                              "block w-full",
                              seriesClassForProject(analytics.projectOrder, segment.project),
                            )}
                            style={{
                              height: `${Math.max(12, Math.round((segment.count / bucket.total) * 100))}%`,
                            }}
                          />
                        ))}
                      </div>
                    ) : (
                      <span className="h-[2px] w-full max-w-8 rounded-full bg-border/50" />
                    )}
                  </button>
                );
              })}
            </div>

            <div className="mt-1.5 flex items-center justify-between text-3xs tabular-nums text-muted-foreground">
              <span>{formatClock(analytics.timeline[0]?.startMs ?? 0)}</span>
              {analytics.timeline.length > 2 ? (
                <span>
                  {formatClock(
                    analytics.timeline[Math.floor(analytics.timeline.length / 2)]?.startMs ?? 0,
                  )}
                </span>
              ) : null}
              <span>{formatClock(analytics.timeline.at(-1)?.endMs ?? 0)}</span>
            </div>
          </div>

          {analytics.projectOrder.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {analytics.projectOrder.map((projectKey) => {
                const isSelected = activeProjectFilter === projectKey;
                const count = heartbeats.filter(
                  (hb) => (hb.project?.trim() || UNKNOWN_PROJECT_SENTINEL) === projectKey,
                ).length;
                return (
                  <button
                    key={projectKey}
                    type="button"
                    onClick={() => toggleProjectFilter(projectKey)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      isSelected
                        ? "border-primary/60 bg-primary/10 text-foreground"
                        : "border-border/60 bg-background/60 text-muted-foreground hover:border-border hover:text-foreground",
                    )}
                  >
                    <span
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        seriesClassForProject(analytics.projectOrder, projectKey),
                      )}
                    />
                    <span className="max-w-36 truncate font-mono text-2xs">
                      {projectDisplayName(projectKey)}
                    </span>
                    <span className="tabular-nums text-2xs opacity-75">{count}</span>
                  </button>
                );
              })}
            </div>
          ) : null}
        </div>
      ) : null}

      {view === "projects" ? (
        <div className="space-y-2.5 px-3 py-4 sm:px-4">
          {analytics.projects.map((item) => {
            const isSelected = activeProjectFilter === item.project;
            const widthPct = Math.max(4, Math.round(item.share * 100));
            return (
              <button
                key={item.project}
                type="button"
                onClick={() => toggleProjectFilter(item.project)}
                className={cn(
                  "block w-full rounded-lg border p-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  isSelected
                    ? "border-primary/60 bg-primary/6"
                    : "border-border/50 bg-background/50 hover:border-border hover:bg-accent/25",
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className={cn(
                        "size-2.5 shrink-0 rounded-full",
                        seriesClassForProject(analytics.projectOrder, item.project),
                      )}
                    />
                    <span className="truncate font-mono text-xs font-medium text-foreground">
                      {projectDisplayName(item.project)}
                    </span>
                    {item.topBranch ? (
                      <Badge variant="outline" size="sm">
                        {item.topBranch}
                      </Badge>
                    ) : null}
                    {item.topLanguage ? (
                      <Badge variant="secondary" size="sm">
                        {item.topLanguage}
                      </Badge>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2 text-xs tabular-nums">
                    <span className="font-semibold text-foreground">{item.count}</span>
                    <span className="w-9 text-right text-muted-foreground">
                      {formatPercent(item.share)}
                    </span>
                  </div>
                </div>

                <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-muted/60">
                  <div
                    className={cn(
                      "h-full rounded-full transition-all",
                      seriesClassForProject(analytics.projectOrder, item.project),
                    )}
                    style={{ width: `${widthPct}%` }}
                  />
                </div>

                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-2xs text-muted-foreground tabular-nums">
                  <div className="flex flex-wrap items-center gap-3">
                    {item.bySource.agent > 0 ? (
                      <span>{gt`AI: ${{ count: item.bySource.agent }}`}</span>
                    ) : null}
                    {item.bySource.active_chat > 0 ? (
                      <span>{gt`Open chat: ${{ count: item.bySource.active_chat }}`}</span>
                    ) : null}
                    {item.bySource.file > 0 ? (
                      <span>{gt`File: ${{ count: item.bySource.file }}`}</span>
                    ) : null}
                    {item.bySource.manual > 0 ? (
                      <span>{gt`Manual: ${{ count: item.bySource.manual }}`}</span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-2">
                    {item.queued > 0 ? (
                      <span className="text-warning-foreground">
                        {gt`${{ count: item.queued }} queued`}
                      </span>
                    ) : null}
                    {item.error > 0 ? (
                      <span className="text-destructive-foreground">
                        {gt`${{ count: item.error }} error`}
                      </span>
                    ) : null}
                    <span>{formatClock(item.lastSeenIso, true)}</span>
                  </div>
                </div>
              </button>
            );
          })}
        </div>
      ) : null}

      {view === "sources" ? (
        <div className="grid gap-4 px-3 py-4 sm:grid-cols-2 sm:px-4">
          <div className="space-y-3 rounded-lg border border-border/50 bg-background/50 p-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-medium text-foreground">
                <T>By source</T>
              </h3>
              <span className="text-2xs tabular-nums text-muted-foreground">
                {gt`${{ pct: writeRatio }}% writes`}
              </span>
            </div>
            <div className="space-y-2.5">
              {analytics.sources.map((entry) => (
                <div key={entry.source} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-foreground">{sourceLabel(entry.source)}</span>
                    <span className="tabular-nums text-muted-foreground">
                      {`${entry.count} (${formatPercent(entry.share)})`}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted/60">
                    <div
                      className={cn("h-full rounded-full", SOURCE_BAR_CLASSES[entry.source])}
                      style={{
                        width: `${entry.count > 0 ? Math.max(3, Math.round(entry.share * 100)) : 0}%`,
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="space-y-3 rounded-lg border border-border/50 bg-background/50 p-3">
            <h3 className="text-xs font-medium text-foreground">
              <T>Categories & languages</T>
            </h3>
            <div className="space-y-2.5">
              {analytics.categories.map((cat) => (
                <div key={cat.key} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="truncate text-foreground">{cat.key}</span>
                    <span className="tabular-nums text-muted-foreground">
                      {`${cat.count} (${formatPercent(cat.share)})`}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted/60">
                    <div
                      className="h-full rounded-full bg-foreground/55"
                      style={{ width: `${Math.max(4, Math.round(cat.share * 100))}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
            {analytics.languages.length > 0 ? (
              <div className="flex flex-wrap gap-1.5 border-t border-border/40 pt-2.5">
                {analytics.languages.map((lang) => (
                  <Badge key={lang.key} variant="outline" size="sm">
                    <span>{lang.key}</span>
                    <span className="tabular-nums opacity-70">{lang.count}</span>
                  </Badge>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {view === "log" ? (
        <div className="divide-y divide-border/40">
          <div className="max-h-80 overflow-y-auto divide-y divide-border/40">
            {visibleLogs.map((hb) => (
              <div
                key={`${hb.time}-${hb.entity}-${hb.source}-${hb.status}-${hb.project ?? ""}-${hb.isWrite ? "w" : "r"}`}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs sm:px-4"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="w-20 shrink-0 whitespace-nowrap font-mono text-2xs tabular-nums text-muted-foreground">
                    {formatClock(hb.time, true)}
                  </span>
                  <span
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      seriesClassForProject(
                        analytics.projectOrder,
                        hb.project?.trim() || UNKNOWN_PROJECT_SENTINEL,
                      ),
                    )}
                  />
                  <span className="max-w-32 shrink-0 truncate font-mono text-2xs font-medium text-foreground">
                    {hb.project ?? gt`Unknown`}
                  </span>
                  <span className="min-w-0 truncate font-mono text-2xs text-muted-foreground">
                    {fileBasename(hb.entity)}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {hb.branch ? (
                    <span className="hidden max-w-24 truncate font-mono text-3xs text-muted-foreground md:inline">
                      {hb.branch}
                    </span>
                  ) : null}
                  <Badge variant="secondary" size="sm">
                    {sourceLabel(hb.source)}
                  </Badge>
                  <Badge
                    size="sm"
                    variant={
                      hb.status === "sent"
                        ? "success"
                        : hb.status === "queued"
                          ? "warning"
                          : "error"
                    }
                  >
                    {hb.status === "sent"
                      ? gt`Sent`
                      : hb.status === "queued"
                        ? gt`Queued`
                        : gt`Error`}
                  </Badge>
                </div>
              </div>
            ))}
          </div>
          {filteredHeartbeats.length > 15 ? (
            <div className="flex justify-center px-3 py-2">
              <Button size="xs" variant="ghost" onClick={() => setShowAllLogs((prev) => !prev)}>
                {showAllLogs
                  ? gt`Show fewer`
                  : gt`Show all ${{ count: filteredHeartbeats.length }} heartbeats`}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
